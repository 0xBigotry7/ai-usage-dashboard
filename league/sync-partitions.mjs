// Read the high water mark before fetching rows. Concurrent writes can only
// be replayed next round, never skipped. A whole bucket replaces its previous
// contents, including a newly empty day or a different winning device.
const MAX_BUCKETS = 64;

async function changedBuckets(db, account, kind, cursor) {
  const [{ results: [head] }, changes] = await db.batch([
    db.prepare('SELECT COALESCE(MAX(revision), 0) AS revision FROM sync_partitions WHERE account_id = ? AND kind = ?')
      .bind(account, kind),
    ...(cursor === null ? [] : [db.prepare(`
      SELECT bucket FROM sync_partitions
      WHERE account_id = ? AND kind = ? AND revision > ?
      ORDER BY revision LIMIT ?`).bind(account, kind, cursor, MAX_BUCKETS + 1)]),
  ]);
  const reset = !changes || cursor > head.revision || changes.results.length > MAX_BUCKETS;
  return { revision: head.revision, buckets: reset ? null : changes.results.map(r => r.bucket) };
}

export async function readChanges(db, account, params, quota) {
  const cursor = key => {
    const raw = params.get(key);
    return /^\d{1,16}$/.test(raw) && Number.isSafeInteger(Number(raw)) ? Number(raw) : null;
  };
  const day = await changedBuckets(db, account, 'day', cursor('dayCursor'));
  const changes = { dayRevision: day.revision, days: day.buckets };
  if (quota) {
    const hour = await changedBuckets(db, account, 'hour', cursor('hourCursor'));
    changes.hourRevision = hour.revision;
    changes.hours = hour.buckets?.map(Number) ?? null;
  }
  return changes;
}

// The leaderboard needs only the winning total for each mirrored session.
// Device coverage counts each device's own sessions, including mirrors.
// Recompute a dirty day once, atomically with the read, even when two devices
// publish at once. An old client, a correction or a purge dirties the same day.
// A row 'other:<name>' names a part of a row 'other' and is counted there.
export async function dayRollups(db, account) {
  // Re-tag subquery results with json(). SQLite can otherwise quote
  // aggregated arrays as strings at a subquery boundary.
  const [, days] = await db.batch([
    db.prepare(`
      UPDATE sync_partitions AS p INDEXED BY sync_dirty_days SET rollup = json_object(
        'scores', json((
          SELECT json_group_array(json_array(source, model, total)) FROM (
            SELECT source, model, SUM(winner) AS total FROM (
              SELECT source, model, MAX(total_tokens) AS winner
              FROM sync_daily_usage INDEXED BY sync_daily_usage_account_date
              WHERE account_id = p.account_id AND utc_date = p.bucket AND model NOT LIKE 'other:%'
              GROUP BY source, model, session_hash
            ) GROUP BY source, model ORDER BY source, model
          )
        )),
        'devices', json((
          SELECT json_group_array(json_array(device_id, total)) FROM (
            SELECT device_id, SUM(total_tokens) AS total
            FROM sync_daily_usage INDEXED BY sync_daily_usage_account_date
            WHERE account_id = p.account_id AND utc_date = p.bucket AND model NOT LIKE 'other:%'
            GROUP BY device_id
          )
        ))
      )
      WHERE account_id = ? AND kind = 'day' AND rollup IS NULL`).bind(account),
    db.prepare(`SELECT bucket, revision, rollup FROM sync_partitions
      WHERE account_id = ? AND kind = 'day' ORDER BY bucket`).bind(account),
  ]);
  // A Worker from before names counted them too, if it was back for a while.
  if (days.results.some(({ rollup }) => rollup.includes('"other:'))) {
    await db.prepare(`UPDATE sync_partitions SET rollup = NULL
      WHERE account_id = ? AND kind = 'day' AND rollup LIKE '%"other:%'`).bind(account).run();
    return dayRollups(db, account);
  }
  return days.results.map(({ bucket, revision, rollup }) => ({ date: bucket, revision, ...JSON.parse(rollup) }));
}

export async function deviceCoverage(db, account, unchanged) {
  const devices = (await db.prepare(`SELECT id, label, platform, created_at, last_seen_at
    FROM sync_devices WHERE account_id = ? ORDER BY created_at`).bind(account).all()).results;
  // On an unchanged pull only labels, activity and membership can differ.
  if (unchanged) return devices;
  const byId = new Map(devices.map(d => [d.id, Object.assign(d, {
    total_tokens: 0, active_days: 0, first_date: null, last_date: null,
  })]));
  for (const day of await dayRollups(db, account)) {
    for (const [id, total] of day.devices) {
      const device = byId.get(id);
      if (!device) continue;
      device.total_tokens += total;
      device.active_days++;
      device.first_date ??= day.date;
      device.last_date = day.date;
    }
  }
  return devices;
}

// Of a session that several devices have, a peer knows one row. If it is the
// row of a device about to leave, the peer needs that of one that stays. So
// the days on which this can be get a new version.
export const renewSharedDays = (db, account, device) => db.prepare(`
  UPDATE sync_partitions
  SET revision = (SELECT MAX(revision) + 1 FROM sync_partitions WHERE account_id = ? AND kind = 'day')
  WHERE account_id = ? AND kind = 'day' AND bucket IN (
    SELECT utc_date FROM sync_daily_usage AS gone WHERE account_id = ? AND device_id = ? AND EXISTS (
      SELECT 1 FROM sync_daily_usage WHERE account_id = ?
        AND device_id IN (SELECT id FROM sync_devices WHERE account_id = ? AND id <> ?)
        AND utc_date = gone.utc_date AND source = gone.source AND model = gone.model AND session_hash = gone.session_hash))`)
  .bind(account, account, account, device, account, account, device);

export function periodScores(days, period) {
  const [start, end] = period.split('..');
  return days.filter(({ date }) => period === 'all' ||
    (end ? date >= start && date <= end : date.startsWith(start)))
    .flatMap(({ date, scores }) => scores.map(([source, model, total_tokens]) =>
      ({ utc_date: date, source, model, total_tokens })));
}

// Apps read 31 days. One day more is for a computer whose clock is behind.
const READING_HOURS = 32 * 24;
// What one transaction takes on, so that requests never wait long for it.
const ACCOUNTS_AT_ONCE = 50;
const READINGS_AT_ONCE = 1_000;

// Each deleted reading gives its hour a new version, and more than 64 changed
// hours would make every device download all readings again. So the versions of
// these hours go in the same transaction. Only the account's newest stays, even
// on an hour without readings: versions count on from it, and a cursor ahead of
// them would miss what comes next. A device sees one changed, empty hour.
export async function deleteOldReadings(db, now) {
  const before = Math.floor(now / 3_600_000) - READING_HOURS;
  const { results: accounts } = await db.prepare(`SELECT id FROM sync_accounts AS a WHERE EXISTS (
    SELECT 1 FROM sync_quota_hourly INDEXED BY sync_quota_hourly_account_bucket WHERE account_id = a.id AND hour_bucket < ?)`)
    .bind(before).all();
  for (let i = 0; i < accounts.length; i += ACCOUNTS_AT_ONCE) {
    const ids = JSON.stringify(accounts.slice(i, i + ACCOUNTS_AT_ONCE).map(account => account.id));
    try {
      for (let deleted = READINGS_AT_ONCE; deleted === READINGS_AT_ONCE;) {
        const [{ results }] = await db.batch([
          db.prepare(`DELETE FROM sync_quota_hourly WHERE (account_id, device_id, provider_id, window_id, hour_bucket) IN (
            SELECT account_id, device_id, provider_id, window_id, hour_bucket
            FROM sync_quota_hourly INDEXED BY sync_quota_hourly_account_bucket
            WHERE account_id IN (SELECT value FROM json_each(?)) AND hour_bucket < ? LIMIT ?) RETURNING 1`)
            .bind(ids, before, READINGS_AT_ONCE),
          db.prepare(`DELETE FROM sync_partitions AS p
            WHERE account_id IN (SELECT value FROM json_each(?)) AND kind = 'hour' AND bucket < ?
              AND revision < (SELECT MAX(revision) FROM sync_partitions WHERE account_id = p.account_id AND kind = 'hour')`)
            .bind(ids, String(before)),
        ]);
        deleted = results.length;
      }
    } catch {
      // The next night tries these accounts again.
    }
  }
}
