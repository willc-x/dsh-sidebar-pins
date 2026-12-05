export const MAX_IDS = 256;

export function normalizeIds(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const ids = [];
  for (const id of value) {
    if (typeof id !== 'string' || id.length === 0 || id.length > 256 || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
    if (ids.length === MAX_IDS) break;
  }
  return ids;
}

function failure(code, message) {
  return { ok: false, error: { code, message, details: {} } };
}

function validChanges(value) {
  return Array.isArray(value)
    && value.length > 0 && value.length <= MAX_IDS
    && value.every(change => change && typeof change.id === 'string'
      && change.id.length > 0 && change.id.length <= 256 && change.id !== 'plugins'
      && typeof change.unpinned === 'boolean');
}

export function createPinRpcHandler({ readIds, updateIds }) {
  return async (endpoint, payload) => {
    try {
      if (endpoint === 'get') {
        return { ok: true, value: { unpinned: normalizeIds(await readIds()) } };
      }
      if (endpoint !== 'update') return failure('sidebar-pins/not-found', 'Unknown sidebar pin operation');
      const changes = payload?.changes;
      if (!validChanges(changes)) {
        return failure('sidebar-pins/invalid-request', 'Expected between 1 and 256 sidebar pin changes');
      }
      await updateIds(current => {
        const ids = new Set(normalizeIds(current));
        for (const { id, unpinned } of changes) {
          if (unpinned) ids.add(id);
          else ids.delete(id);
        }
        if (ids.size > MAX_IDS) throw new Error('Too many unpinned sidebar panels');
        return [...ids];
      });
      return { ok: true, value: null };
    } catch {
      return failure('sidebar-pins/persistence-failed', 'The sidebar pin choices could not be saved or loaded');
    }
  };
}
