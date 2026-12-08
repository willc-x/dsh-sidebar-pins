import assert from 'node:assert/strict';
import { test } from 'node:test';
import { apply, inject } from './index.js';

function start(saved) {
  const routes = new Map();
  const entry = {};
  const cleanups = [];
  const services = {
    configEditor: {
      async edit(target, change) {
        assert.equal(target, entry);
        saved.current = change(saved.current);
      },
    },
    // The rc.5 shared carrier is available without a separate rpc.handle or webServer.
    connection: {
      fetch: {
        register(route) {
          assert.ok(!routes.has(route.path));
          routes.set(route.path, route);
          return () => routes.delete(route.path);
        },
      },
    },
  };
  apply({
    fiber: { entry },
    get: name => services[name],
    effect: register => cleanups.push(register()),
  }, { unpinned: { get: () => saved.current.unpinned } });
  return { routes, stop: () => cleanups.forEach(cleanup => cleanup()) };
}

function post(route, body, contentType = 'application/json') {
  return route.fetch(new Request(`http://localhost${route.path}`, {
    method: 'POST', headers: { 'Content-Type': contentType }, body,
  }));
}

async function call(host, endpoint, payload) {
  const method = `dsh-sidebar-pins/${endpoint}`;
  const route = host.routes.get(`/api/${method}`);
  assert.deepEqual(route.methods, ['POST']);
  assert.equal(route.requestBody, 'buffered');
  const response = await post(route, JSON.stringify({ type: 'client-request', rpcId: 'test', method, payload }));
  assert.equal(response.status, 200);
  const message = await response.json();
  assert.equal(message.type, 'server-response');
  assert.equal(message.rpcId, 'test');
  return message.result;
}

test('starts on the shared carrier and reads the same saved configuration after restart', async () => {
  assert.deepEqual(inject, ['configEditor', 'connection']);
  const saved = { current: { unpinned: ['team'] } };
  const host = start(saved);
  assert.deepEqual(await call(host, 'get', {}), { ok: true, value: { unpinned: ['team'] } });
  assert.equal((await call(host, 'update', { changes: [{ id: 'tasks', unpinned: true }] })).ok, true);
  host.stop();
  assert.equal(host.routes.size, 0);

  const restarted = start(saved);
  try {
    assert.deepEqual(await call(restarted, 'get', {}), { ok: true, value: { unpinned: ['team', 'tasks'] } });
  } finally {
    restarted.stop();
  }
});

test('rejects malformed envelopes without changing the saved pins', async () => {
  const saved = { current: { unpinned: ['team'] } };
  const host = start(saved);
  try {
    const route = host.routes.get('/api/dsh-sidebar-pins/update');
    assert.equal((await post(route, '{}', 'text/plain')).status, 415);
    assert.equal((await post(route, '{')).status, 400);
    const message = { type: 'client-request', method: 'dsh-sidebar-pins/update', payload: { changes: [{ id: 'team', unpinned: false }] } };
    assert.equal((await post(route, JSON.stringify(message))).status, 400);
    assert.equal((await post(route, JSON.stringify({ ...message, rpcId: 'test', method: 'dsh-sidebar-pins/get' }))).status, 400);
    assert.deepEqual(saved.current.unpinned, ['team']);
  } finally {
    host.stop();
  }
});
