import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { createPinRpcHandler } from './host-state.js';

const source = readFileSync(fileURLToPath(new URL('./client.js', import.meta.url)), 'utf8');

function createHost(initialIds = []) {
  let savedIds = [...initialIds];
  const handler = createPinRpcHandler({
    readIds: () => savedIds,
    updateIds: async change => { savedIds = change(savedIds); },
  });
  return {
    handle: handler,
    savedIds: () => [...savedIds],
  };
}

function createSidebarOwner(initialIds = []) {
  let unpinned = [...initialIds];
  const listeners = new Set();
  const changes = [];
  const pins = {
    getSnapshot: () => [...unpinned],
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const setPinned = (id, pinned) => {
    changes.push([id, pinned]);
    if (id === 'plugins') return;
    const next = new Set(unpinned);
    if (pinned) next.delete(id);
    else next.add(id);
    const nextIds = [...next];
    if (nextIds.length === unpinned.length && nextIds.every((value, index) => value === unpinned[index])) return;
    unpinned = nextIds;
    for (const listener of listeners) listener();
  };
  return {
    options: { name: 'sidebar' },
    inject: () => ({ setPinned, hooks: { entryPins: pins } }),
    changes,
    unpinned: () => [...unpinned],
    setPinned,
  };
}

function createClient({ host, initialOwner, rpcCall } = {}) {
  let definition;
  let nextTimerId = 1;
  const timers = new Map();
  vm.runInNewContext(source, {
    window: {
      __ModuleLoader__: { load(module) { definition = module; } },
      setTimeout(callback, delay) {
        const id = nextTimerId++;
        timers.set(id, { callback, delay });
        return id;
      },
      clearTimeout(id) { timers.delete(id); },
    },
    console: { warn() {} },
  });
  assert.equal(definition.id, 'dsh-sidebar-pins');
  const plugin = definition.factory();
  assert.deepEqual(Array.from(plugin.inject), ['slots', 'connection']);

  let owner = initialOwner;
  const sidebarListeners = new Set();
  const slots = {
    entriesOfSlot(name) {
      assert.equal(name, 'sidebar');
      return owner ? [owner] : [];
    },
    subscribe(name, listener) {
      assert.equal(name, 'sidebar');
      sidebarListeners.add(listener);
      return () => sidebarListeners.delete(listener);
    },
    setOwner(next) {
      owner = next;
      for (const listener of sidebarListeners) listener();
    },
  };
  const call = rpcCall ?? ((channel, endpoint, payload) => {
    assert.equal(channel, '/dsh-sidebar-pins');
    return host.handle(endpoint, payload);
  });
  let connectionState = 'connected';
  const connectionListeners = new Set();
  const connection = {
    rpc: { call },
    state: {
      getSnapshot: () => connectionState,
      subscribe(listener) {
        connectionListeners.add(listener);
        return () => connectionListeners.delete(listener);
      },
    },
  };
  let cleanup;
  plugin.apply({
    slots,
    connection,
    effect(effect) { cleanup = effect(); },
  });
  return {
    slots,
    cleanup: () => cleanup?.(),
    runNextTimer() {
      const first = timers.entries().next();
      if (first.done) return undefined;
      const [id, timer] = first.value;
      timers.delete(id);
      timer.callback();
      return timer.delay;
    },
    pendingTimerDelays: () => [...timers.values()].map(timer => timer.delay),
    setConnectionState(next) {
      connectionState = next;
      for (const listener of connectionListeners) listener();
    },
  };
}

async function flush() {
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
}

function assertIds(actual, expected) {
  assert.deepEqual([...actual].sort(), [...expected].sort());
}

test('restores at sidebar startup without opening More and saves later changes', async () => {
  const host = createHost(['automation']);
  const sidebar = createSidebarOwner();
  createClient({ host, initialOwner: sidebar });
  await flush();

  assertIds(sidebar.unpinned(), ['automation']);
  sidebar.setPinned('teams', false);
  await flush();
  assert.deepEqual(host.savedIds(), ['automation', 'teams']);

  sidebar.setPinned('automation', true);
  await flush();
  assert.deepEqual(host.savedIds(), ['teams']);
});

test('restores an ID even when the sidebar owner mounts after hydration', async () => {
  const host = createHost(['automation', 'temporary-panel']);
  const client = createClient({ host });
  await flush();

  const sidebar = createSidebarOwner();
  client.slots.setOwner(sidebar);
  assert.deepEqual(sidebar.unpinned(), ['automation', 'temporary-panel']);
  assert.deepEqual(host.savedIds(), ['automation', 'temporary-panel']);
});

test('merges a user unpin made while the initial Host read is pending', async () => {
  const host = createHost(['automation']);
  let resolveGet;
  const pendingGet = new Promise(resolve => { resolveGet = resolve; });
  const sidebar = createSidebarOwner();
  createClient({
    initialOwner: sidebar,
    rpcCall(channel, endpoint, payload) {
      assert.equal(channel, '/dsh-sidebar-pins');
      if (endpoint === 'get') return pendingGet;
      return host.handle(endpoint, payload);
    },
  });

  sidebar.setPinned('teams', false);
  resolveGet({ ok: true, value: { unpinned: ['automation'] } });
  await flush();

  assertIds(sidebar.unpinned(), ['teams', 'automation']);
  assert.deepEqual(host.savedIds(), ['automation', 'teams']);
});

test('preserves pre-hydration pin changes if the original sidebar owner disappears', async () => {
  const host = createHost(['automation']);
  let resolveGet;
  const pendingGet = new Promise(resolve => { resolveGet = resolve; });
  const originalSidebar = createSidebarOwner();
  const client = createClient({
    initialOwner: originalSidebar,
    rpcCall(channel, endpoint, payload) {
      assert.equal(channel, '/dsh-sidebar-pins');
      if (endpoint === 'get') return pendingGet;
      return host.handle(endpoint, payload);
    },
  });

  originalSidebar.setPinned('teams', false);
  client.slots.setOwner(undefined);
  resolveGet({ ok: true, value: { unpinned: ['automation'] } });
  await flush();

  const replacementSidebar = createSidebarOwner();
  client.slots.setOwner(replacementSidebar);
  await flush();
  assert.deepEqual(replacementSidebar.unpinned(), ['automation', 'teams']);
  assert.deepEqual(host.savedIds(), ['automation', 'teams']);
  client.cleanup();
});

test('retries a failed startup read and merges changes made before retry', async () => {
  const host = createHost(['automation']);
  let getCalls = 0;
  const sidebar = createSidebarOwner();
  const client = createClient({
    initialOwner: sidebar,
    rpcCall(channel, endpoint, payload) {
      assert.equal(channel, '/dsh-sidebar-pins');
      if (endpoint === 'get' && getCalls++ === 0) {
        return { ok: false, error: { message: 'temporary startup failure' } };
      }
      return host.handle(endpoint, payload);
    },
  });

  sidebar.setPinned('teams', false);
  await flush();
  assert.deepEqual(client.pendingTimerDelays(), [500]);
  assert.equal(client.runNextTimer(), 500);
  await flush();

  assert.equal(getCalls, 2);
  assertIds(sidebar.unpinned(), ['automation', 'teams']);
  assert.deepEqual(host.savedIds(), ['automation', 'teams']);
  client.cleanup();
});

test('retries a failed save without requiring another sidebar action', async () => {
  const host = createHost();
  let setCalls = 0;
  const sidebar = createSidebarOwner();
  const client = createClient({
    initialOwner: sidebar,
    rpcCall(channel, endpoint, payload) {
      assert.equal(channel, '/dsh-sidebar-pins');
      if (endpoint === 'update' && setCalls++ === 0) {
        return { ok: false, error: { message: 'temporary save failure' } };
      }
      return host.handle(endpoint, payload);
    },
  });
  await flush();

  sidebar.setPinned('automation', false);
  await flush();
  assert.deepEqual(client.pendingTimerDelays(), [500]);
  assert.equal(client.runNextTimer(), 500);
  await flush();

  assert.equal(setCalls, 2);
  assert.deepEqual(host.savedIds(), ['automation']);
  client.cleanup();
});

test('two windows do not overwrite each other’s changes to different panels', async () => {
  const host = createHost(['automation']);
  const left = createSidebarOwner();
  const right = createSidebarOwner();
  const first = createClient({ host, initialOwner: left });
  const second = createClient({ host, initialOwner: right });
  await flush();

  left.setPinned('teams', false);
  right.setPinned('automation', true);
  right.setPinned('connectors', false);
  await flush();
  assertIds(host.savedIds(), ['teams', 'connectors']);

  first.cleanup();
  second.cleanup();
  const reopened = createSidebarOwner();
  const third = createClient({ host, initialOwner: reopened });
  await flush();
  assertIds(reopened.unpinned(), ['teams', 'connectors']);
  third.cleanup();
});

test('reconnect saves a newer re-pin instead of retrying an older failed unpin', async () => {
  const host = createHost();
  let failFirstUpdate;
  const firstUpdate = new Promise(resolve => { failFirstUpdate = resolve; });
  let updateCalls = 0;
  const sidebar = createSidebarOwner();
  const client = createClient({
    initialOwner: sidebar,
    rpcCall(channel, endpoint, payload) {
      assert.equal(channel, '/dsh-sidebar-pins');
      if (endpoint === 'update' && updateCalls++ === 0) return firstUpdate;
      return host.handle(endpoint, payload);
    },
  });
  await flush();
  client.setConnectionState('disconnected');
  sidebar.setPinned('automation', false);
  sidebar.setPinned('automation', true);
  failFirstUpdate({ ok: false, error: { message: 'connection lost' } });
  await flush();
  assert.deepEqual(client.pendingTimerDelays(), [500]);

  client.setConnectionState('connected');
  await flush();
  assert.equal(updateCalls, 2);
  assert.deepEqual(host.savedIds(), []);
  assert.deepEqual(client.pendingTimerDelays(), []);
  client.cleanup();
});

test('follows a replacement sidebar owner and stops listening to the old one', async () => {
  const host = createHost(['automation']);
  const oldSidebar = createSidebarOwner();
  const client = createClient({ host, initialOwner: oldSidebar });
  await flush();
  assert.deepEqual(oldSidebar.unpinned(), ['automation']);

  const newSidebar = createSidebarOwner();
  client.slots.setOwner(newSidebar);
  assert.deepEqual(newSidebar.unpinned(), ['automation']);
  oldSidebar.setPinned('teams', false);
  await flush();
  assert.deepEqual(host.savedIds(), ['automation']);
  client.cleanup();
});

test('keeps the UI path usable when Host persistence is unavailable', async () => {
  const sidebar = createSidebarOwner();
  createClient({
    initialOwner: sidebar,
    rpcCall: async () => ({ ok: false, error: { message: 'Host unavailable' } }),
  });
  sidebar.setPinned('automation', false);
  await flush();
  assertIds(sidebar.unpinned(), ['automation']);
});
