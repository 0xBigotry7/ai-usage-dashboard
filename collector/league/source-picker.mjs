// The legacy embedded page checked all eight tools by default. Even a change
// to the history range wrote that list. Checked defaults do not prove use.
const oldDefaults = ['codex', 'claude', 'kimi', 'antigravity', 'opencode', 'gemini-cli', 'qwen-code', 'command-code'];

function restore(ids, storage) {
  try {
    const raw = storage.getItem('league-sources');
    const saved = raw === null ? ids : JSON.parse(raw);
    const extra = storage.getItem('league-added-sources');
    const added = extra === null ? [] : JSON.parse(extra);
    if (Array.isArray(saved) && Array.isArray(added)) {
      const legacy = extra === null && saved.length === oldDefaults.length && oldDefaults.every(id => saved.includes(id));
      return {
        wanted: new Set(ids.filter(id => legacy || saved.includes(id))),
        pinned: new Set(ids.filter(id => added.includes(id))),
      };
    }
  } catch { /* A malformed or inaccessible preference must not broaden a scan. */ }
  return { wanted: new Set(), pinned: new Set() };
}

export function sourcePicker(ids, storage) {
  const { wanted, pinned } = restore(ids, storage);
  let detected = new Set();
  function save() {
    try {
      storage.setItem('league-sources', JSON.stringify([...wanted]));
      storage.setItem('league-added-sources', JSON.stringify([...pinned]));
    } catch { /* Session only. */ }
  }
  return {
    get wantsScan() { return wanted.size > 0; },
    choices() {
      return ids.map(id => {
        const visible = detected.has(id) || pinned.has(id);
        return { id, checked: visible && wanted.has(id), visible };
      });
    },
    select(id, on) {
      if (!ids.includes(id)) return;
      if (on) {
        wanted.add(id);
        if (!detected.has(id)) pinned.add(id);
      } else {
        wanted.delete(id);
        pinned.delete(id);
        // Turning off the last visible tool also opts out of future auto-reads.
        if (![...wanted].some(key => detected.has(key) || pinned.has(key))) wanted.clear();
      }
      save();
    },
    clear() {
      wanted.clear();
      pinned.clear();
      save();
    },
    // Discovery is independent of a local scan. Never expand to the entire
    // catalogue when the collector is unavailable or returns unknown tools.
    async discover(request = fetch) {
      try {
        const response = await request('./discover', {
          method: 'POST', credentials: 'omit', redirect: 'error',
          headers: { 'X-League-Local': 'scan' }, signal: AbortSignal.timeout(5000),
        });
        if (!response.ok) return 'failed';
        const { sources } = await response.json();
        if (!Array.isArray(sources)) return 'failed';
        detected = new Set(ids.filter(id => sources.includes(id)));
        return detected.size ? 'ready' : 'empty';
      } catch {
        return 'failed';
      }
    },
  };
}
