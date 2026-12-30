//! Token counts from the Antigravity CLI's conversation databases.
//!
//! Ported from `collector/league/local-logs.mjs` (`fields`, `readConversation`,
//! `scanFiles`, `replay`) and `collector/local-token-logs.mjs` (periods and
//! summaries). The databases are opened read-only and immutable: nothing is
//! written, checkpointed or created beside them. Only counters, times, model
//! names and response ids (as SHA-256) are read; prompts are never read.
//!
//! The JavaScript collector also keeps a gzip cache on disk under
//! `~/.usage-hub/cache/antigravity-v1`. This port keeps the in-memory cache
//! only and never writes to that folder.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use std::time::UNIX_EPOCH;

use rusqlite::types::ValueRef;
use rusqlite::{Connection, OpenFlags};
use sha2::{Digest, Sha256};

use crate::model::{ModelUsage, TokenUsage, Window};
use crate::source::{env_value, home_dir, Env};
use crate::text::{iso, js_round, utf16_prefix, MAX_SAFE_INTEGER};

const DAY_MS: i64 = 86_400_000;
const WEEK_SECONDS: i64 = 7 * 24 * 60 * 60;
const SCAN_WINDOW_MS: i64 = 8 * DAY_MS;
const MAX_TIME_MS: u128 = 8_640_000_000_000_000;
const MIN_TIME_MS: u128 = 1_000_000_000_000;
const MAX_COUNT: u128 = 1_000_000_000;

// ---------------------------------------------------------------------------
// Protobuf: only what the counters need.

#[derive(Clone, Copy, Debug, PartialEq)]
enum Pb<'a> {
    Var(u128),
    Bytes(&'a [u8]),
}

impl Pb<'_> {
    /// JavaScript truthiness: zero is false, a byte array is always true.
    fn truthy(self) -> bool {
        !matches!(self, Pb::Var(0))
    }
}

#[derive(Debug)]
struct Malformed;

/// The fields of one message, last value of a key winning.
#[derive(Debug, Default)]
struct Fields<'a>(Vec<(u32, Pb<'a>)>);

impl<'a> Fields<'a> {
    fn get(&self, key: u32) -> Option<Pb<'a>> {
        self.0
            .iter()
            .rev()
            .find(|(candidate, _)| *candidate == key)
            .map(|(_, value)| *value)
    }

    /// `fields(parent[key])`: a missing field is an empty message, a number
    /// where a message should be is an error.
    fn message(&self, key: u32) -> Result<Fields<'a>, Malformed> {
        match self.get(key) {
            None => Ok(Fields::default()),
            Some(Pb::Bytes(bytes)) => fields(bytes),
            Some(Pb::Var(_)) => Err(Malformed),
        }
    }
}

fn varint(buffer: &[u8], position: &mut usize) -> Result<u128, Malformed> {
    let mut value: u128 = 0;
    for index in 0..10 {
        let Some(&byte) = buffer.get(*position) else { break };
        *position += 1;
        value += u128::from(byte & 127) << (7 * index);
        if byte < 128 {
            return Ok(value);
        }
    }
    Err(Malformed)
}

/// Reads wire types 0 (varint), 1 and 5 (skipped) and 2 (length-delimited).
/// A truncated record is an error, never a count.
fn fields(buffer: &[u8]) -> Result<Fields<'_>, Malformed> {
    let mut position = 0;
    let mut result = Vec::new();
    while position < buffer.len() {
        let tag = varint(buffer, &mut position)?;
        let key = tag / 8;
        if key == 0 || key > 536_870_911 {
            return Err(Malformed);
        }
        let key = key as u32;
        match tag % 8 {
            0 => result.push((key, Pb::Var(varint(buffer, &mut position)?))),
            1 => position += 8,
            2 => {
                let size = varint(buffer, &mut position)?;
                if size > (buffer.len() - position) as u128 {
                    return Err(Malformed);
                }
                let size = size as usize;
                result.push((key, Pb::Bytes(&buffer[position..position + size])));
                position += size;
            }
            5 => position += 4,
            _ => return Err(Malformed),
        }
        if position > buffer.len() {
            return Err(Malformed);
        }
    }
    Ok(Fields(result))
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// A response id is a non-empty byte string; anything else is none.
fn response_id(value: Option<Pb<'_>>) -> Option<String> {
    match value {
        Some(Pb::Bytes(bytes)) if !bytes.is_empty() => Some(hex(bytes)),
        _ => None,
    }
}

/// A counter as JavaScript would hold it: a number, or something that is not
/// one (a byte string where a number was expected).
#[derive(Clone, Copy, Debug, PartialEq)]
enum Count {
    Number(u128),
    NotANumber,
}

impl Count {
    fn of(value: Option<Pb<'_>>) -> Option<Count> {
        value.map(|found| match found {
            Pb::Var(number) => Count::Number(number),
            Pb::Bytes(_) => Count::NotANumber,
        })
    }

    fn truthy(self) -> bool {
        self != Count::Number(0)
    }

    fn safe(self) -> Option<u128> {
        match self {
            Count::Number(number) if number <= MAX_SAFE_INTEGER => Some(number),
            _ => None,
        }
    }

    fn plus(self, other: Count) -> Count {
        match (self, other) {
            (Count::Number(left), Count::Number(right)) => Count::Number(left + right),
            _ => Count::NotANumber,
        }
    }
}

// ---------------------------------------------------------------------------
// One conversation database.

/// The row index as SQLite holds it, kept for the session key and for the
/// lookup of a step's time.
#[derive(Clone, Debug, PartialEq)]
struct RowIndex {
    text: String,
    integer: Option<u128>,
}

#[derive(Clone, Debug, PartialEq)]
struct RawRecord {
    ms: i64,
    model: String,
    /// input, cache read, cache write, output
    counts: [u64; 4],
    /// SHA-256 of the response id; the id itself is not kept.
    id: Option<[u8; 32]>,
    index: Option<String>,
    reasoning: Option<u64>,
}

#[derive(Clone, Debug, Default, PartialEq)]
struct FileResult {
    partial: bool,
    records: Vec<RawRecord>,
}

fn valid_counters(ms: Option<u128>, counts: [Count; 4]) -> Option<(i64, [u64; 4])> {
    let ms = ms.filter(|value| (MIN_TIME_MS..=MAX_TIME_MS).contains(value))?;
    let mut valid = [0u64; 4];
    for (slot, count) in valid.iter_mut().zip(counts) {
        *slot = count.safe().filter(|number| *number <= MAX_COUNT)? as u64;
    }
    Some((ms as i64, valid))
}

/// `pathToFileURL(path).href + "?mode=ro&immutable=1"`.
fn immutable_uri(path: &Path) -> String {
    let mut uri = String::from("file://");
    for byte in path.to_string_lossy().bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'/' | b'-' | b'.' | b'_' | b'~') {
            uri.push(byte as char);
        } else {
            uri.push_str(&format!("%{byte:02X}"));
        }
    }
    uri.push_str("?mode=ro&immutable=1");
    uri
}

/// Only numbers are kept as times: a byte string can never be a valid one.
fn keep(at: Pb<'_>) -> Pb<'static> {
    match at {
        Pb::Var(number) => Pb::Var(number),
        Pb::Bytes(_) => Pb::Bytes(&[]),
    }
}

fn blob<'a>(value: ValueRef<'a>) -> Result<&'a [u8], Malformed> {
    match value {
        ValueRef::Blob(bytes) => Ok(bytes),
        _ => Err(Malformed),
    }
}

fn read_conversation(path: &Path) -> rusqlite::Result<FileResult> {
    let database = Connection::open_with_flags(
        immutable_uri(path),
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_URI | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    database.execute_batch("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON")?;
    let mut result = FileResult::default();
    let mut times: HashMap<String, Pb<'static>> = HashMap::new();
    let mut indices: HashMap<u128, Pb<'static>> = HashMap::new();
    let mut seen: HashSet<String> = HashSet::new();

    let mut steps = database.prepare("SELECT metadata FROM steps WHERE step_type=15 AND metadata IS NOT NULL")?;
    let mut rows = steps.query([])?;
    while let Some(row) = rows.next()? {
        let read = (|| -> Result<(), Malformed> {
            let step = fields(blob(row.get_ref(0).map_err(|_| Malformed)?)?)?;
            let at = step.message(1)?.get(1);
            let id = response_id(step.message(9)?.get(11));
            let index = step.message(20)?.get(3);
            let Some(at) = at.filter(|value| value.truthy()) else {
                return Ok(());
            };
            if let Some(id) = id {
                times.insert(id, keep(at));
            }
            if let Some(Pb::Var(index)) = index {
                indices.insert(index, keep(at));
            }
            Ok(())
        })();
        if read.is_err() {
            result.partial = true;
        }
    }
    drop(rows);
    drop(steps);

    let mut generations = database.prepare("SELECT idx,data FROM gen_metadata WHERE data IS NOT NULL")?;
    let mut rows = generations.query([])?;
    while let Some(row) = rows.next()? {
        let index = match row.get_ref(0)? {
            ValueRef::Integer(value) => RowIndex {
                text: value.to_string(),
                integer: u128::try_from(value).ok(),
            },
            ValueRef::Null => RowIndex {
                text: "null".into(),
                integer: None,
            },
            ValueRef::Real(value) => RowIndex {
                text: value.to_string(),
                integer: None,
            },
            ValueRef::Text(text) => RowIndex {
                text: String::from_utf8_lossy(text).into_owned(),
                integer: None,
            },
            ValueRef::Blob(_) => RowIndex {
                text: String::new(),
                integer: None,
            },
        };
        let mut partial = false;
        let read = (|| -> Result<(), Malformed> {
            let data = fields(blob(row.get_ref(1).map_err(|_| Malformed)?)?)?;
            let chat = data.message(1)?;
            if !chat.get(4).is_some_and(Pb::truthy) {
                return Ok(());
            }
            let usage = chat.message(4)?;
            let id = response_id(usage.get(11));
            if id.as_ref().is_some_and(|id| seen.contains(id)) {
                return Ok(());
            }
            if matches!(usage.get(11), Some(Pb::Var(_))) {
                partial = true;
            }
            let at = chat
                .message(9)?
                .message(4)?
                .get(1)
                .filter(|value| value.truthy())
                .or_else(|| id.as_ref().and_then(|id| times.get(id).copied()))
                .or_else(|| index.integer.and_then(|key| indices.get(&key).copied()));
            let count = |key: u32| Count::of(usage.get(key));
            let zero = Count::Number(0);
            let output = match count(3) {
                Some(value) if value.truthy() => value,
                _ => count(9).unwrap_or(zero).plus(count(10).unwrap_or(zero)),
            };
            let nothing = |value: Option<Count>| !value.is_some_and(Count::truthy);
            if nothing(count(2)) && nothing(count(5)) && nothing(count(4)) && !output.truthy() {
                return Ok(());
            }
            // Thinking is a subset of output. Only split it when all available
            // component counters agree with the inclusive total.
            let mut reasoning = None;
            if let Some(thinking) = count(9) {
                let agrees = match (thinking.safe(), output.safe()) {
                    (Some(thinking), Some(output)) if thinking <= output => match count(10) {
                        None => true,
                        Some(rest) => rest.safe().is_some_and(|rest| thinking + rest == output),
                    },
                    _ => false,
                };
                if agrees {
                    reasoning = thinking.safe().map(|value| value as u64);
                } else {
                    partial = true;
                }
            }
            let model = match chat.get(19) {
                None => String::new(),
                Some(Pb::Bytes(bytes)) => String::from_utf8_lossy(bytes).into_owned(),
                Some(Pb::Var(_)) => return Err(Malformed),
            };
            let ms = match at {
                Some(Pb::Var(seconds)) => seconds.checked_mul(1000),
                _ => None,
            };
            // With an id, the JavaScript formats the day first, which fails
            // for a time no calendar has.
            if id.is_some() && ms.is_none_or(|value| value > MAX_TIME_MS) {
                return Err(Malformed);
            }
            let counts = [
                count(2).unwrap_or(zero),
                count(5).unwrap_or(zero),
                count(4).unwrap_or(zero),
                output,
            ];
            match valid_counters(ms, counts) {
                Some((ms, counts)) => {
                    if counts.iter().any(|count| *count > 0) {
                        result.records.push(RawRecord {
                            ms,
                            model,
                            counts,
                            id: id.as_ref().map(|id| Sha256::digest(id.as_bytes()).into()),
                            index: id.is_none().then(|| index.text.clone()),
                            reasoning,
                        });
                    }
                }
                None => partial = true,
            }
            if let (Some(id), Some(_)) = (id, at) {
                seen.insert(id);
            }
            Ok(())
        })();
        if read.is_err() || partial {
            result.partial = true;
        }
    }
    Ok(result)
}

// ---------------------------------------------------------------------------
// The folder of conversations.

/// What tells one state of a file from the next (`rolloutMetadata`).
#[derive(Clone, Debug, PartialEq)]
struct FileState {
    identity: (u64, u64, i128),
    modified: Vec<i128>,
    size: u64,
    mtime_ms: f64,
    active_wal: bool,
}

fn nanoseconds(seconds: i64, nanos: i64) -> i128 {
    i128::from(seconds) * 1_000_000_000 + i128::from(nanos)
}

fn file_state(path: &Path) -> Option<FileState> {
    let info = fs::symlink_metadata(path).ok()?;
    if !info.is_file() {
        return None;
    }
    let born = info
        .created()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |since| since.as_nanos() as i128);
    let mtime = nanoseconds(info.mtime(), info.mtime_nsec());
    Some(FileState {
        identity: (info.dev(), info.ino(), born),
        modified: vec![mtime, nanoseconds(info.ctime(), info.ctime_nsec())],
        size: info.size(),
        mtime_ms: mtime as f64 / 1e6,
        active_wal: false,
    })
}

/// A write-ahead log can change while the main file stays as it was.
fn database_state(path: &Path) -> Result<FileState, ()> {
    let mut state = file_state(path).ok_or(())?;
    let mut wal_path = path.as_os_str().to_owned();
    wal_path.push("-wal");
    match fs::symlink_metadata(&wal_path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => return Err(()),
        Ok(_) => {
            if let Some(wal) = file_state(Path::new(&wal_path)) {
                state.modified.extend([
                    i128::from(wal.identity.0),
                    i128::from(wal.identity.1),
                    wal.identity.2,
                    i128::from(wal.size),
                ]);
                state.modified.extend(wal.modified);
                state.mtime_ms = state.mtime_ms.max(wal.mtime_ms);
                state.active_wal = wal.size > 0;
            }
        }
    }
    Ok(state)
}

/// A usage record after de-duplication and the time filter.
#[derive(Clone, Debug, PartialEq)]
pub struct Record {
    pub key: String,
    pub ms: i64,
    pub model: String,
    pub input_tokens: u64,
    pub cached_input_tokens: u64,
    pub output_tokens: u64,
    pub reasoning_output_tokens: Option<u64>,
}

#[derive(Debug, Default)]
pub struct Scan {
    pub records: Vec<Record>,
    pub partial: bool,
    /// Databases opened and read on this scan (the rest came from memory).
    pub files_read: usize,
    pub files_seen: usize,
}

type FileCache = HashMap<String, (FileState, FileResult)>;
static CACHES: LazyLock<Mutex<HashMap<PathBuf, FileCache>>> = LazyLock::new(Default::default);

/// Forgets what earlier scans parsed. For tests.
pub fn clear_cache() {
    if let Ok(mut caches) = CACHES.lock() {
        caches.clear();
    }
}

/// The `.db` files of a folder. A linked folder or file is not followed and
/// marks the scan as partial.
fn database_files(root: &Path, partial: &mut bool) -> Vec<(String, PathBuf)> {
    let mut found = Vec::new();
    match fs::symlink_metadata(root) {
        Ok(info) if info.file_type().is_symlink() => {
            *partial = true;
            return found;
        }
        Ok(_) => {}
        Err(error) => {
            if error.kind() != std::io::ErrorKind::NotFound {
                *partial = true;
            }
            return found;
        }
    }
    let entries = match fs::read_dir(root) {
        Ok(entries) => entries,
        Err(error) => {
            if error.kind() != std::io::ErrorKind::NotFound {
                *partial = true;
            }
            return found;
        }
    };
    for entry in entries {
        let Ok(entry) = entry else {
            *partial = true;
            break;
        };
        let name = entry.file_name().to_string_lossy().into_owned();
        let Ok(kind) = entry.file_type() else {
            *partial = true;
            break;
        };
        if kind.is_symlink() {
            if name.ends_with(".db") {
                *partial = true;
            }
        } else if kind.is_file() && name.ends_with(".db") {
            found.push((name, entry.path()));
        }
    }
    found
}

/// Reads every conversation changed within the scan window and returns the
/// records between `since` and `now`, each response counted once.
pub fn scan_conversations(root: &Path, now: i64, since: i64) -> Scan {
    let mut scan = Scan::default();
    let mut caches = CACHES.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if caches.len() > 32 && !caches.contains_key(root) {
        caches.clear();
    }
    let cache = caches.entry(root.to_path_buf()).or_default();
    let filter_by_mtime = since > 0 && (now - crate::text::now_ms()).abs() < DAY_MS;
    let mut seen: HashSet<[u8; 32]> = HashSet::new();
    let mut visited: HashSet<String> = HashSet::new();

    for (key, path) in database_files(root, &mut scan.partial) {
        scan.files_seen += 1;
        let Ok(state) = database_state(&path) else {
            scan.partial = true;
            continue;
        };
        if filter_by_mtime && state.mtime_ms < (since - DAY_MS) as f64 {
            continue;
        }
        let cached = cache
            .get(&key)
            .filter(|(known, _)| *known == state)
            .map(|(_, result)| result.clone());
        let result = match cached {
            Some(result) => result,
            None => {
                scan.files_read += 1;
                match read_conversation(&path) {
                    Ok(result) => {
                        // `immutable=1` sees only checkpointed pages: a reading
                        // taken beside a live log, or while the file changed,
                        // is used once and not kept.
                        let settled = !state.active_wal && database_state(&path).ok().as_ref() == Some(&state);
                        if !result.partial && settled {
                            cache.insert(key.clone(), (state, result.clone()));
                        } else {
                            cache.remove(&key);
                        }
                        result
                    }
                    Err(_) => {
                        cache.remove(&key);
                        scan.partial = true;
                        continue;
                    }
                }
            }
        };
        if cache.contains_key(&key) {
            visited.insert(key.clone());
        }
        if result.partial {
            scan.partial = true;
        }
        for record in &result.records {
            if let Some(id) = record.id {
                if !seen.insert(id) {
                    continue;
                }
            }
            if record.ms < since || record.ms > now {
                continue;
            }
            let [input, cache_read, cache_write, output] = record.counts;
            let total = input + cache_read + cache_write + output;
            if total == 0 {
                continue;
            }
            let session = match (&record.id, &record.index) {
                (Some(id), _) => hex(id),
                (None, index) => format!("{key}/{}", index.as_deref().unwrap_or("undefined")),
            };
            let safe_output = if output <= total { output } else { 0 };
            let safe_input = total - safe_output;
            scan.records.push(Record {
                key: session,
                ms: record.ms,
                model: record.model.clone(),
                input_tokens: safe_input,
                cached_input_tokens: if cache_read <= safe_input { cache_read } else { 0 },
                output_tokens: safe_output,
                reasoning_output_tokens: record.reasoning.filter(|value| *value <= safe_output),
            });
        }
    }
    if !scan.partial {
        cache.retain(|key, _| visited.contains(key));
    }
    scan
}

// ---------------------------------------------------------------------------
// Periods and summaries.

const FALLBACK_MODEL: &str = "Antigravity";
const COVERAGE_NOTE: &str = "Some conversation databases or records could not be read, so this total is approximate.";
const ASSUMPTION_TODAY: &str = "Counts deduplicated usage from this machine's Antigravity CLI logs since local midnight; total = input (incl. cached) + output (incl. reasoning); prompts are never read.";
const ASSUMPTION_CYCLE: &str = "Counts deduplicated usage from this machine's Antigravity CLI logs over the subscription cycle window; total = input (incl. cached) + output; other devices excluded.";
const ASSUMPTION_ROLLING: &str = "Counts deduplicated usage from this machine's Antigravity CLI logs over the trailing 7 days; total = input (incl. cached) + output; other devices excluded.";

pub fn conversations_dir(env: &Env) -> PathBuf {
    let home = env.get("HOME").map(|home| home.trim()).filter(|home| !home.is_empty());
    Path::new(home.unwrap_or(&home_dir()))
        .join(".gemini")
        .join("antigravity-cli")
        .join("conversations")
}

fn is_disabled(env: &Env, key: &str) -> bool {
    env_value(env, key).is_some_and(|value| ["0", "false", "off", "no"].contains(&value.to_ascii_lowercase().as_str()))
}

/// Local midnight before `now`, as `Date.setHours(0, 0, 0, 0)`.
fn local_day_start_ms(now: i64) -> i64 {
    use chrono::{Local, TimeZone};
    Local
        .timestamp_millis_opt(now)
        .single()
        .and_then(|time| time.date_naive().and_hms_opt(0, 0, 0))
        .and_then(|midnight| Local.from_local_datetime(&midnight).earliest())
        .map_or(now - now.rem_euclid(DAY_MS), |midnight| midnight.timestamp_millis())
}

/// Control and bidi formatting characters that must never enter a label.
fn unsafe_label_character(character: char) -> bool {
    matches!(character,
        '\u{0000}'..='\u{001f}' | '\u{007f}'..='\u{009f}' | '\u{200b}' | '\u{200e}' | '\u{200f}'
        | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}' | '\u{feff}')
}

fn sanitize_model_label(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .filter(|character| !unsafe_label_character(*character))
        .collect();
    let cut = utf16_prefix(cleaned.trim(), 60);
    if cut.is_empty() {
        FALLBACK_MODEL.to_string()
    } else {
        cut.to_string()
    }
}

fn model_id(label: &str, used: &mut HashSet<String>) -> String {
    let mut slug = String::new();
    for character in label.to_lowercase().chars() {
        if character.is_ascii_lowercase() || character.is_ascii_digit() {
            slug.push(character);
        } else if !slug.ends_with('-') {
            slug.push('-');
        }
    }
    let slug = slug.trim_matches('-');
    let base = format!("antigravity-log-{}", if slug.is_empty() { "unknown" } else { slug });
    let base = utf16_prefix(&base, 74).to_string();
    let mut candidate = base.clone();
    let mut suffix = 2;
    while used.contains(&candidate) {
        candidate = format!("{base}-{suffix}");
        suffix += 1;
    }
    used.insert(candidate.clone());
    candidate
}

struct Period {
    id: &'static str,
    since_ms: i64,
    seconds: i64,
}

/// The week the counts are for: the subscription's own, taken from the last
/// weekly window that is running (the tightest), else the trailing 7 days.
fn weekly_period(windows: &[Window], now: i64) -> Period {
    let running: Vec<(&Window, i64)> = windows
        .iter()
        .filter(|window| window.duration_seconds == WEEK_SECONDS)
        .filter_map(|window| {
            let resets = crate::text::js_date_parse(window.resets_at.as_deref()?)?;
            let start = resets - window.duration_seconds * 1000;
            (start <= now && resets > now).then_some((window, resets))
        })
        .collect();
    let chosen = running
        .iter()
        .find(|(window, _)| window.id == "weekly")
        .or(running.last());
    match chosen {
        Some((window, resets)) => Period {
            id: "weekly_cycle",
            since_ms: resets - window.duration_seconds * 1000,
            seconds: window.duration_seconds,
        },
        None => Period {
            id: "rolling_7d",
            since_ms: now - WEEK_SECONDS * 1000,
            seconds: WEEK_SECONDS,
        },
    }
}

#[derive(Default)]
struct Totals {
    input: u64,
    cached: u64,
    output: u64,
    reasoning: u64,
    has_reasoning: bool,
}

impl Totals {
    fn add(&mut self, record: &Record) {
        self.input += record.input_tokens;
        self.cached += record.cached_input_tokens;
        self.output += record.output_tokens;
        if let Some(reasoning) = record.reasoning_output_tokens {
            self.reasoning += reasoning;
            self.has_reasoning = true;
        }
    }

    fn reasoning(&self) -> Option<u64> {
        (self.has_reasoning && self.reasoning <= self.output).then_some(self.reasoning)
    }
}

struct Summary {
    totals: Totals,
    sessions: u64,
    models: Vec<ModelUsage>,
}

fn summarize(records: &[Record], since_ms: i64, until_ms: i64) -> Summary {
    let mut totals = Totals::default();
    let mut order: Vec<String> = Vec::new();
    let mut by_model: HashMap<String, Totals> = HashMap::new();
    let mut sessions: HashSet<&str> = HashSet::new();
    for record in records
        .iter()
        .filter(|record| record.ms >= since_ms && record.ms <= until_ms)
    {
        totals.add(record);
        // Records without a response id are keyed "<file>.db/<row>": the file
        // is the session.
        let session = match record.key.rsplit_once('/') {
            Some((file, row))
                if file.ends_with(".db") && !row.is_empty() && row.bytes().all(|byte| byte.is_ascii_digit()) =>
            {
                file
            }
            _ => record.key.as_str(),
        };
        sessions.insert(session);
        let label = sanitize_model_label(&record.model);
        if !by_model.contains_key(&label) {
            order.push(label.clone());
        }
        by_model.entry(label).or_default().add(record);
    }
    let mut listed: Vec<(String, Totals)> = order
        .into_iter()
        .filter_map(|label| by_model.remove(&label).map(|entry| (label, entry)))
        .collect();
    // JavaScript breaks a tie with `localeCompare`; plain order is used here.
    listed.sort_by(|(left_label, left), (right_label, right)| {
        (right.input + right.output)
            .cmp(&(left.input + left.output))
            .then_with(|| left_label.cmp(right_label))
    });
    let mut used = HashSet::new();
    let models = listed
        .into_iter()
        .map(|(label, entry)| ModelUsage {
            id: model_id(&label, &mut used),
            estimated_tokens: entry.input + entry.output,
            input_tokens: entry.input,
            cached_input_tokens: entry.cached,
            output_tokens: entry.output,
            reasoning_output_tokens: entry.reasoning(),
            counted_in_total: true,
            label,
        })
        .collect();
    Summary {
        totals,
        sessions: sessions.len() as u64,
        models,
    }
}

fn estimate(
    summary: Summary,
    since_ms: i64,
    seconds: i64,
    period_id: &'static str,
    partial: bool,
    zero_is_a_reading: bool,
) -> Option<TokenUsage> {
    let total = summary.totals.input + summary.totals.output;
    if total == 0 && !zero_is_a_reading {
        return None;
    }
    let assumption = match period_id {
        "today" => ASSUMPTION_TODAY,
        "weekly_cycle" => ASSUMPTION_CYCLE,
        _ => ASSUMPTION_ROLLING,
    };
    Some(TokenUsage {
        basis: "session_logs",
        period_id,
        scope: "local_device",
        estimated: partial,
        total_tokens: total,
        input_tokens: summary.totals.input,
        cached_input_tokens: summary.totals.cached,
        output_tokens: summary.totals.output,
        reasoning_output_tokens: summary.totals.reasoning(),
        period_seconds: seconds,
        period_start_at: iso(since_ms),
        session_count: summary.sessions,
        models: summary.models,
        assumption: if partial {
            format!("{assumption} {COVERAGE_NOTE}")
        } else {
            assumption.to_string()
        },
        coverage_note: partial.then(|| COVERAGE_NOTE.to_string()),
    })
}

/// The layers a scan gives: today, the week, and the trailing 7 days when the
/// week followed the subscription's cycle.
pub fn layers(scan: &Scan, windows: &[Window], now: i64) -> Vec<TokenUsage> {
    let week = weekly_period(windows, now);
    let weekly = estimate(
        summarize(&scan.records, week.since_ms, now),
        week.since_ms,
        week.seconds,
        week.id,
        scan.partial,
        false,
    );
    let rolling = if week.id == "weekly_cycle" {
        let since = now - WEEK_SECONDS * 1000;
        estimate(
            summarize(&scan.records, since, now),
            since,
            WEEK_SECONDS,
            "rolling_7d",
            scan.partial,
            false,
        )
    } else {
        None
    };
    let midnight = local_day_start_ms(now);
    let today_seconds = (js_round((now - midnight) as f64 / 1000.0) as i64).max(60);
    let today = estimate(
        summarize(&scan.records, midnight, now),
        midnight,
        today_seconds,
        "today",
        scan.partial,
        weekly.is_some() || rolling.is_some(),
    );
    [today, weekly, rolling].into_iter().flatten().collect()
}

/// `estimateAntigravitySessionLogTokenEstimates`. Blocking: call it from a
/// blocking thread.
pub fn estimate_session_log_tokens(env: &Env, windows: &[Window], now: i64) -> Vec<TokenUsage> {
    if is_disabled(env, "USAGE_HUB_ANTIGRAVITY_LOG_ESTIMATE") {
        return Vec::new();
    }
    let scan = scan_conversations(&conversations_dir(env), now, (now - SCAN_WINDOW_MS).max(0));
    layers(&scan, windows, now)
}

/// The layer a card shows as its own: today, else the cycle, else 7 days.
pub fn preferred(estimates: &[TokenUsage]) -> Option<TokenUsage> {
    ["today", "weekly_cycle", "rolling_7d"]
        .iter()
        .find_map(|period| estimates.iter().find(|estimate| estimate.period_id == *period))
        .or(estimates.first())
        .cloned()
}

#[cfg(test)]
pub(crate) mod fixtures {
    //! The fixture builder of `tests/kimi-antigravity-tokens.test.mjs`
    //! (`encodeProto`, `createAntigravityDb`), in Rust.

    use rusqlite::Connection;
    use std::path::Path;

    pub enum Value {
        Number(u64),
        Bytes(Vec<u8>),
    }

    pub fn varint(mut value: u64) -> Vec<u8> {
        let mut bytes = Vec::new();
        while value >= 128 {
            bytes.push((value % 128) as u8 | 128);
            value /= 128;
        }
        bytes.push(value as u8);
        bytes
    }

    pub fn proto(fields: &[(u64, Option<Value>)]) -> Vec<u8> {
        let mut out = Vec::new();
        for (key, value) in fields {
            match value {
                None => {}
                Some(Value::Number(number)) => {
                    out.extend(varint(key * 8));
                    out.extend(varint(*number));
                }
                Some(Value::Bytes(bytes)) => {
                    out.extend(varint(key * 8 + 2));
                    out.extend(varint(bytes.len() as u64));
                    out.extend(bytes);
                }
            }
        }
        out
    }

    #[derive(Default, Clone)]
    pub struct Row {
        pub idx: i64,
        pub step_time: Option<u64>,
        pub chat_time: Option<u64>,
        pub step_idx: Option<u64>,
        pub response_id: Option<&'static str>,
        pub model: Option<&'static str>,
        pub input_other: Option<u64>,
        pub output: Option<u64>,
        pub cache_write: Option<u64>,
        pub cache_read: Option<u64>,
        pub reasoning: Option<u64>,
        pub non_reasoning_output: Option<u64>,
    }

    pub fn create_db(path: &Path, rows: &[Row]) {
        let number = |value: Option<u64>| value.map(Value::Number);
        let text = |value: Option<&str>| value.map(|text| Value::Bytes(text.as_bytes().to_vec()));
        let db = Connection::open(path).expect("open");
        db.execute_batch(
            "CREATE TABLE steps(step_type INTEGER, metadata BLOB); CREATE TABLE gen_metadata(idx INTEGER, data BLOB);",
        )
        .expect("schema");
        for row in rows {
            if let Some(time) = row.step_time {
                let step = proto(&[
                    (1, Some(Value::Bytes(proto(&[(1, Some(Value::Number(time)))])))),
                    (
                        9,
                        row.response_id.map(|id| Value::Bytes(proto(&[(11, text(Some(id)))]))),
                    ),
                    (
                        20,
                        row.step_idx
                            .map(|idx| Value::Bytes(proto(&[(3, Some(Value::Number(idx)))]))),
                    ),
                ]);
                db.execute("INSERT INTO steps VALUES(15, ?)", [step]).expect("step");
            }
            let usage = proto(&[
                (2, number(row.input_other)),
                (3, number(row.output)),
                (4, number(row.cache_write)),
                (5, number(row.cache_read)),
                (9, number(row.reasoning)),
                (10, number(row.non_reasoning_output)),
                (11, text(row.response_id)),
            ]);
            let chat = proto(&[
                (4, Some(Value::Bytes(usage))),
                (
                    9,
                    row.chat_time.map(|time| {
                        Value::Bytes(proto(&[(
                            4,
                            Some(Value::Bytes(proto(&[(1, Some(Value::Number(time)))]))),
                        )]))
                    }),
                ),
                (19, text(row.model)),
            ]);
            let data = proto(&[(1, Some(Value::Bytes(chat)))]);
            db.execute(
                "INSERT INTO gen_metadata VALUES(?, ?)",
                rusqlite::params![row.idx, data],
            )
            .expect("gen");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::fixtures::{create_db, proto, Row, Value};
    use super::*;

    const HOUR_MS: i64 = 3_600_000;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "burnrings-core-{name}-{}-{}",
            std::process::id(),
            crate::text::now_ms()
        ));
        fs::create_dir_all(&dir).expect("temp dir");
        dir
    }

    fn noon() -> i64 {
        local_day_start_ms(crate::text::now_ms()) + 12 * HOUR_MS
    }

    #[test]
    fn reads_protobuf_fields_and_refuses_truncated_ones() {
        let message = proto(&[(1, Some(Value::Number(300))), (2, Some(Value::Bytes(b"ab".to_vec())))]);
        let read = fields(&message).expect("valid");
        assert_eq!(read.get(1), Some(Pb::Var(300)));
        assert_eq!(read.get(2), Some(Pb::Bytes(b"ab")));
        assert!(fields(&message[..message.len() - 1]).is_err());
        // Wire type 3 (group) is not read.
        assert!(fields(&[0x0b]).is_err());
        // Fixed-width fields are skipped.
        assert_eq!(
            fields(&[0x0d, 1, 2, 3, 4, 0x08, 7]).expect("fixed32").get(1),
            Some(Pb::Var(7))
        );
        assert!(fields(&[0x0d, 1, 2]).is_err());
    }

    // tests/kimi-antigravity-tokens.test.mjs:344
    #[test]
    fn aggregates_counters_reasoning_and_deduplicates_response_ids() {
        clear_cache();
        let home = temp_dir("tokens");
        let conversations = home.join(".gemini/antigravity-cli/conversations");
        fs::create_dir_all(&conversations).expect("dir");
        let now = noon();
        let today = ((now - HOUR_MS) / 1000) as u64;
        let three_days_ago = ((now - 3 * DAY_MS) / 1000) as u64;
        let fifteen_days_ago = ((now - 15 * DAY_MS) / 1000) as u64;
        let thinking = Row {
            idx: 1,
            step_time: Some(today),
            response_id: Some("resp-dup-secret-1"),
            model: Some("gemini-3.5-flash"),
            input_other: Some(400),
            cache_write: Some(40),
            cache_read: Some(900),
            output: Some(120),
            reasoning: Some(100),
            non_reasoning_output: Some(20),
            ..Row::default()
        };
        create_db(
            &conversations.join("secret-conv-one.db"),
            &[
                thinking.clone(),
                Row {
                    idx: 2,
                    ..thinking.clone()
                },
                Row {
                    idx: 3,
                    chat_time: Some(today + 60),
                    response_id: Some("resp-claude-secret-2"),
                    model: Some("claude-sonnet-4-6"),
                    input_other: Some(200),
                    cache_write: Some(0),
                    cache_read: Some(300),
                    output: Some(80),
                    ..Row::default()
                },
                Row {
                    idx: 4,
                    chat_time: Some(fifteen_days_ago),
                    response_id: Some("resp-ancient-3"),
                    model: Some("gemini-3.5-flash"),
                    input_other: Some(50_000),
                    cache_read: Some(50_000),
                    output: Some(10_000),
                    ..Row::default()
                },
            ],
        );
        create_db(
            &conversations.join("secret-conv-two.db"),
            &[
                thinking.clone(),
                Row {
                    idx: 2,
                    chat_time: Some(three_days_ago),
                    response_id: Some("resp-week-4"),
                    model: Some("gemini-3.5-flash"),
                    input_other: Some(1000),
                    cache_read: Some(2000),
                    output: Some(500),
                    ..Row::default()
                },
            ],
        );
        let env: Env = [("HOME".to_string(), home.to_string_lossy().into_owned())].into();
        let estimates = estimate_session_log_tokens(&env, &[], now);
        let ids: Vec<&str> = estimates.iter().map(|estimate| estimate.period_id).collect();
        assert_eq!(ids, ["today", "rolling_7d"]);

        let today_layer = &estimates[0];
        // 400 + 40 + 900 + 120 = 1460, and 200 + 300 + 80 = 580.
        assert_eq!(today_layer.total_tokens, 2040);
        assert_eq!(today_layer.output_tokens, 200);
        assert_eq!(today_layer.input_tokens, 1840);
        assert_eq!(today_layer.cached_input_tokens, 1200);
        assert_eq!(today_layer.reasoning_output_tokens, Some(100));
        assert_eq!(today_layer.session_count, 2);
        assert!(!today_layer.estimated);
        assert_eq!(today_layer.models[0].id, "antigravity-log-gemini-3-5-flash");
        assert_eq!(today_layer.models[0].reasoning_output_tokens, Some(100));
        assert_eq!(today_layer.models[1].label, "claude-sonnet-4-6");
        assert_eq!(today_layer.models[1].reasoning_output_tokens, None);

        let week = &estimates[1];
        assert_eq!(week.total_tokens, 2040 + 3500);
        assert_eq!(week.session_count, 3);
        assert_eq!(week.period_seconds, WEEK_SECONDS);
        assert_eq!(preferred(&estimates).map(|estimate| estimate.period_id), Some("today"));

        // Nothing was written beside the databases.
        let names: Vec<String> = fs::read_dir(&conversations)
            .expect("list")
            .map(|entry| entry.expect("entry").file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(names.len(), 2, "{names:?}");

        // Opt-out.
        let mut off = env.clone();
        off.insert("USAGE_HUB_ANTIGRAVITY_LOG_ESTIMATE".into(), "off".into());
        assert!(estimate_session_log_tokens(&off, &[], now).is_empty());
        fs::remove_dir_all(home).ok();
    }

    #[test]
    fn follows_the_tightest_weekly_window_and_keeps_a_zero_today() {
        clear_cache();
        let home = temp_dir("weekly");
        let conversations = home.join(".gemini/antigravity-cli/conversations");
        fs::create_dir_all(&conversations).expect("dir");
        let now = noon();
        create_db(
            &conversations.join("one.db"),
            &[Row {
                idx: 7,
                step_time: Some(((now - 2 * DAY_MS) / 1000) as u64),
                step_idx: Some(7),
                model: Some("gemini-4-neon"),
                input_other: Some(10),
                reasoning: Some(3),
                non_reasoning_output: Some(4),
                ..Row::default()
            }],
        );
        let window = |id: &str, resets: i64| Window {
            id: id.into(),
            label: id.into(),
            duration_seconds: WEEK_SECONDS,
            resets_at: Some(iso(resets)),
            used_percent: Some(1.0),
            used: None,
            limit: None,
            remaining: None,
            group: "Gemini".into(),
            group_brand: None,
            group_rank: 0,
        };
        let windows = [
            window("3p_weekly", now + DAY_MS),
            window("gemini_weekly", now + 4 * DAY_MS),
        ];
        let env: Env = [("HOME".to_string(), home.to_string_lossy().into_owned())].into();
        let estimates = estimate_session_log_tokens(&env, &windows, now);
        let ids: Vec<&str> = estimates.iter().map(|estimate| estimate.period_id).collect();
        assert_eq!(ids, ["today", "weekly_cycle", "rolling_7d"]);
        assert_eq!(estimates[0].total_tokens, 0);
        assert_eq!(
            estimates[1].period_start_at,
            iso(now + 4 * DAY_MS - WEEK_SECONDS * 1000)
        );
        // Output is thinking + the rest when the total is absent; the time
        // came from the step with the same index; the session is the file.
        assert_eq!(estimates[1].output_tokens, 7);
        assert_eq!(estimates[1].reasoning_output_tokens, Some(3));
        assert_eq!(estimates[1].session_count, 1);
        fs::remove_dir_all(home).ok();
    }

    #[test]
    fn a_linked_folder_or_a_broken_database_makes_the_total_approximate() {
        clear_cache();
        let home = temp_dir("partial");
        let conversations = home.join(".gemini/antigravity-cli/conversations");
        fs::create_dir_all(&conversations).expect("dir");
        let now = noon();
        create_db(
            &conversations.join("good.db"),
            &[Row {
                idx: 1,
                chat_time: Some(((now - HOUR_MS) / 1000) as u64),
                response_id: Some("r1"),
                input_other: Some(5),
                output: Some(5),
                ..Row::default()
            }],
        );
        fs::write(conversations.join("broken.db"), b"this is not a database").expect("write");
        let env: Env = [("HOME".to_string(), home.to_string_lossy().into_owned())].into();
        let estimates = estimate_session_log_tokens(&env, &[], now);
        assert!(estimates[0].estimated);
        assert_eq!(estimates[0].coverage_note.as_deref(), Some(COVERAGE_NOTE));
        assert_eq!(estimates[0].total_tokens, 10);
        assert_eq!(estimates[0].models[0].label, "Antigravity");
        fs::remove_dir_all(home).ok();
    }
}
