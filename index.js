import z from '@deepseek-ai/schemastery';
import { createPinRpcHandler } from './host-state.js';

const RPC_NAMESPACE = 'dsh-sidebar-pins';

export const inject = ['configEditor', 'connection'];

export const Config = z.object({
  unpinned: z.array(String).default([]).volatile(),
});

export function apply(ctx, config) {
  const entry = ctx.fiber.entry;
  const editor = ctx.get('configEditor');
  const connection = ctx.get('connection');
  if (!entry || !editor || typeof connection?.fetch?.register !== 'function') {
    throw new Error('dsh-sidebar-pins requires the Host config editor and Connection Fetch registry');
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

  // In rc.5, rpc.handle() tries to access webServer from the Connection fiber.
  // Exact /api routes use the shared carrier and only dispatch for an owner Peer.
  for (const endpoint of ['get', 'update']) {
    const method = `${RPC_NAMESPACE}/${endpoint}`;
    const path = `/api/${method}`;
    ctx.effect(() => connection.fetch.register({
      path,
      methods: ['POST'],
      requestBody: 'buffered',
      async fetch(request) {
        const mediaType = request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
        if (mediaType !== 'application/json') {
          return new Response('content type must be application/json', { status: 415 });
        }
        const message = await request.json().catch(() => null);
        if (message?.type !== 'client-request' || message.method !== method || typeof message.rpcId !== 'string') {
          return new Response('invalid client-request message', { status: 400 });
        }
        const result = await handler(endpoint, message.payload);
        return Response.json({ type: 'server-response', rpcId: message.rpcId, result });
      },
    }), `dsh-sidebar-pins: ${path} Fetch route`);
  }
}
