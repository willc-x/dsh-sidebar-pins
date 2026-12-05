import assert from 'node:assert/strict';
import test from 'node:test';
import { createPinRpcHandler, MAX_IDS, normalizeIds } from './host-state.js';

const unpin = id => ({ id, unpinned: true });
const pin = id => ({ id, unpinned: false });

test('normalizes IDs, dropping invalid entries and duplicates', () => {
  assert.deepEqual(normalizeIds(['automation', '', 1, 'teams', 'automation', 'x'.repeat(257)]), ['automation', 'teams']);
  assert.equal(normalizeIds(Array.from({ length: MAX_IDS + 3 }, (_, index) => `panel-${index}`)).length, MAX_IDS);
});

test('applies only the requested pin changes to the current profile state', async () => {
  let ids = ['automation', 'unrelated-panel'];
  const handler = createPinRpcHandler({
    readIds: () => ids,
    updateIds: async change => { ids = change(ids); },
  });

  assert.deepEqual(await handler('get', {}), { ok: true, value: { unpinned: ids } });
  const changes = { changes: [unpin('teams'), pin('automation')] };
  assert.deepEqual(await handler('update', changes), { ok: true, value: null });
  assert.deepEqual(ids, ['unrelated-panel', 'teams']);
  await handler('update', changes);
  assert.deepEqual(ids, ['unrelated-panel', 'teams'], 'retrying is idempotent');
});

test('rejects malformed changes, the fixed Plugins panel, and unknown operations', async () => {
  const handler = createPinRpcHandler({ readIds: () => [], updateIds: () => assert.fail('must not write') });
  for (const changes of [undefined, [], [{ id: 'panel', unpinned: 'false' }], [null],
    [unpin('')], [unpin('x'.repeat(257))], [unpin('plugins')], Array(MAX_IDS + 1).fill(unpin('panel'))]) {
    assert.equal((await handler('update', { changes })).error.code, 'sidebar-pins/invalid-request');
  }
  assert.equal((await handler('other', {})).error.code, 'sidebar-pins/not-found');
});

test('returns a clear failure when profile persistence rejects', async () => {
  const handler = createPinRpcHandler({
    readIds: () => [],
    updateIds: async () => { throw new Error('private path detail'); },
  });
  const result = await handler('update', { changes: [unpin('automation')] });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'sidebar-pins/persistence-failed');
  assert.equal(result.error.message, 'The sidebar pin choices could not be saved or loaded');
});
