// The sync service as this repository has it, on an in-memory database. The
// collector tests call it directly, or over HTTP on this computer.
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import worker from '../league/worker.mjs';

export function createWorkerFetchHarness() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON');
  for (const name of ['schema', 'circles', 'sync', 'migrations/0003_sync_partitions']) {
    sqlite.exec(readFileSync(new URL(`../league/${name}.sql`, import.meta.url), 'utf8'));
  }
  const expandSql = (sql, values) => {
    if (!/\?\d+/.test(sql)) return { sql, values };
    const expanded = [];
    const rewritten = sql.replace(/\?(\d+)/g, (_, n) => {
      expanded.push(values[Number(n) - 1]);
      return '?';
    });
    return { sql: rewritten, values: expanded };
  };
  const wrap = (rawSql, rawValues = []) => {
    const { sql, values } = expandSql(rawSql, rawValues);
    const returnsRows = /^\s*(?:SELECT|WITH|PRAGMA)\b|\bRETURNING\b/i.test(sql);
    return {
      returnsRows,
      async first(col) {
        const row = sqlite.prepare(sql).get(...values);
        if (!row) return null;
        return col ? row[col] : row;
      },
      async all() {
        return { results: sqlite.prepare(sql).all(...values) };
      },
      async run() {
        const info = sqlite.prepare(sql).run(...values);
        return { success: true, meta: { changes: info.changes } };
      },
    };
  };
  const db = {
    prepare(sql) {
      return {
        bind(...values) {
          return wrap(sql, values);
        },
        ...wrap(sql, []),
      };
    },
    async batch(statements) {
      sqlite.exec('BEGIN IMMEDIATE');
      try {
        const out = [];
        for (const stmt of statements) {
          if (stmt.returnsRows) {
            out.push(await stmt.all());
          } else {
            await stmt.run();
            out.push({ results: [] });
          }
        }
        sqlite.exec('COMMIT');
        return out;
      } catch (error) {
        try {
          sqlite.exec('ROLLBACK');
        } catch {
          // Already rolled back.
        }
        throw error;
      }
    },
  };
  const env = {
    LEAGUE: db,
    LIMIT: { limit: async () => ({ success: true }) },
    SYNC_PEPPER: 'test-pepper-collector',
  };
  const requests = [];
  const fetchImpl = async (url, init = {}) => {
    requests.push({ url: String(url), method: init.method || 'GET', body: init.body });
    return worker.fetch(new Request(String(url), init), env);
  };
  return {
    sqlite,
    db,
    env,
    requests,
    fetchImpl,
    close: () => sqlite.close(),
  };
}

// GitHub and Google never answer a test: `person` decides who signs in.
export function mockIdentity(t, person) {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async (url, init) => {
    const target = String(url);
    if (target === 'https://github.com/login/oauth/access_token') return Response.json({ access_token: 'synthetic' });
    if (target === 'https://api.github.com/user') return Response.json({ id: person.id, login: person.login });
    if (target === 'https://oauth2.googleapis.com/token') return Response.json({ access_token: 'synthetic' });
    if (target === 'https://openidconnect.googleapis.com/v1/userinfo') return Response.json({ sub: String(person.id) });
    if (!/^http:\/\/127\.0\.0\.1:/.test(target)) throw new Error('A test reached for ' + target);
    return original(url, init);
  };
}

export async function serveWorker(t, harness) {
  const down = { now: false };
  const server = createServer(async (req, res) => {
    if (down.now) { req.socket.destroy(); return; }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const answer = await harness.fetchImpl(`http://127.0.0.1:${server.address().port}${req.url}`, {
      method: req.method, headers: req.headers,
      ...(chunks.length ? { body: Buffer.concat(chunks) } : {}),
    });
    res.writeHead(answer.status, Object.fromEntries(answer.headers));
    res.end(Buffer.from(await answer.arrayBuffer()));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  return { origin: `http://127.0.0.1:${server.address().port}`, down };
}
