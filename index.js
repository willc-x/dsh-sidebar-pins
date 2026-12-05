import z from '@deepseek-ai/schemastery';
import { createPinRpcHandler } from './host-state.js';

const CHANNEL = '/dsh-sidebar-pins';

export const inject = ['configEditor', 'connection', 'webServer'];

export const Config = z.object({
  unpinned: z.array(String).default([]).volatile(),
});

export function apply(ctx, config) {
  const entry = ctx.fiber.entry;
  const editor = ctx.get('configEditor');
  const connection = ctx.get('connection');
  if (!entry || !editor || typeof connection?.rpc?.handle !== 'function') {
    throw new Error('dsh-sidebar-pins requires the Host config editor and authenticated Connection RPC');
  }

  let saveQueue = Promise.resolve();
  const handler = createPinRpcHandler({
    readIds: async () => {
      await saveQueue;
      return config.unpinned.get();
    },
    updateIds: change => {
      const saved = saveQueue.then(() => editor.edit(entry, current => ({
        ...current,
        unpinned: change(current.unpinned ?? config.unpinned.get()),
      })));
      saveQueue = saved.catch(() => {});
      return saved;
    },
  });

  ctx.effect(() => {
    return connection.rpc.handle(CHANNEL, async (endpoint, payload, _signal, peer) => {
      if (peer?.principal?.kind !== 'owner') {
        return { ok: false, error: { code: 'sidebar-pins/forbidden', message: 'Owner access is required', details: {} } };
      }
      return handler(endpoint, payload);
    });
  }, 'dsh-sidebar-pins: authenticated persistence RPC');
}
