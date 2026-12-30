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
              WHERE account_id = p.account_id AND utc_date = p.bucket
              GROUP BY source, model, session_hash
            ) GROUP BY source, model ORDER BY source, model
          )
        )),
        'devices', json((
          SELECT json_group_array(json_array(device_id, total)) FROM (
            SELECT device_id, SUM(total_tokens) AS total
            FROM sync_daily_usage INDEXED BY sync_daily_usage_account_date
            WHERE account_id = p.account_id AND utc_date = p.bucket
            GROUP BY device_id
          )
        ))
      )
      WHERE account_id = ? AND kind = 'day' AND rollup IS NULL`).bind(account),
    db.prepare(`SELECT bucket, revision, rollup FROM sync_partitions
      WHERE account_id = ? AND kind = 'day' ORDER BY bucket`).bind(account),
  ]);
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

export function periodScores(days, period) {
  const [start, end] = period.split('..');
  return days.filter(({ date }) => period === 'all' ||
    (end ? date >= start && date <= end : date.startsWith(start)))
    .flatMap(({ date, scores }) => scores.map(([source, model, total_tokens]) =>
      ({ utc_date: date, source, model, total_tokens })));
}
