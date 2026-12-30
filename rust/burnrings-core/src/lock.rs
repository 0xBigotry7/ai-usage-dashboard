//! The single-collector lock.
//!
//! Ported from `collector/collector-lock.mjs`: SQLite's own file locking on
//! `collector-lock.sqlite`, so that a JavaScript collector and this one keep
//! each other out. The desktop collector holds `BEGIN EXCLUSIVE` for as long
//! as it runs. The file is never deleted: a new file would be a new lock.

use std::os::unix::fs::DirBuilderExt;
use std::path::{Path, PathBuf};

use rusqlite::{Connection, ErrorCode};

use crate::source::{home_dir, Env};

pub struct CollectorLock {
    database: Option<Connection>,
}

fn lock_dir(env: &Env) -> PathBuf {
    if let Some(custom) = env
        .get("USAGE_HUB_DATA_DIR")
        .map(|dir| dir.trim())
        .filter(|dir| !dir.is_empty())
    {
        return std::path::absolute(custom).unwrap_or_else(|_| PathBuf::from(custom));
    }
    let home = env
        .get("HOME")
        .map(|home| home.trim().to_string())
        .filter(|home| !home.is_empty())
        .unwrap_or_else(home_dir);
    Path::new(&home).join(".usage-hub")
}

fn busy(error: &rusqlite::Error) -> bool {
    matches!(
        error.sqlite_error_code(),
        Some(ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked)
    )
}

/// Takes the lock, or says in a sentence who holds it.
pub fn acquire(env: &Env) -> Result<CollectorLock, String> {
    let dir = lock_dir(env);
    let _ = std::fs::DirBuilder::new().recursive(true).mode(0o700).create(&dir);
    let path = dir.join("collector-lock.sqlite");
    let database = Connection::open(&path)
        .map_err(|error| format!("Cannot open the collector lock at {}: {error}", path.display()))?;
    let taken = database
        .busy_timeout(std::time::Duration::ZERO)
        .and_then(|()| database.execute_batch("BEGIN EXCLUSIVE"));
    match taken {
        Ok(()) => Ok(CollectorLock {
            database: Some(database),
        }),
        Err(error) if busy(&error) => {
            // A reader gets through a headless agent's lock (BEGIN IMMEDIATE)
            // and not through the desktop app's (BEGIN EXCLUSIVE).
            let owner = match database.query_row("SELECT count(*) FROM sqlite_schema", [], |row| row.get::<_, i64>(0)) {
                Ok(_) => "another BurnRings headless agent",
                Err(probe) if busy(&probe) => "BurnRings desktop app",
                Err(_) => "another BurnRings collector process",
            };
            Err(format!(
                "Collector lock at {} is held by {owner} (requested by desktop).",
                path.display()
            ))
        }
        Err(error) => Err(format!("Cannot take the collector lock at {}: {error}", path.display())),
    }
}

impl CollectorLock {
    pub fn release(&mut self) {
        if let Some(database) = self.database.take() {
            let _ = database.execute_batch("ROLLBACK");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_second_collector_is_kept_out_until_the_first_lets_go() {
        let dir = std::env::temp_dir().join(format!(
            "burnrings-core-lock-{}-{}",
            std::process::id(),
            crate::text::now_ms()
        ));
        let env: Env = [("USAGE_HUB_DATA_DIR".to_string(), dir.to_string_lossy().into_owned())].into();
        let mut first = acquire(&env).expect("first");
        let refused = acquire(&env).err().expect("held");
        assert!(
            refused.ends_with("is held by BurnRings desktop app (requested by desktop)."),
            "{refused}"
        );
        first.release();
        assert!(acquire(&env).is_ok());
        assert!(dir.join("collector-lock.sqlite").exists());
        std::fs::remove_dir_all(dir).ok();
    }
}
