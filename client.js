window.__ModuleLoader__.load({
  id: 'dsh-sidebar-pins',
  factory() {
    const CHANNEL = '/api';
    const MAX_IDS = 256;
    const RETRY_DELAYS = [500, 1000, 2000, 5000, 10000, 30000];

    function idSet(value) {
      if (!Array.isArray(value)) throw new Error('Expected an array of sidebar panel IDs');
      const ids = new Set();
      for (const id of value) {
        if (typeof id !== 'string' || id.length === 0 || id.length > 256 || id === 'plugins') continue;
        ids.add(id);
        if (ids.size === MAX_IDS) break;
      }
      return ids;
    }

    function warn(operation, error) {
      console.warn(`[dsh-sidebar-pins] ${operation} failed; sidebar pins may not persist.`, error);
    }

    function retry(run, operation) {
      let attempts = 0;
      let timer;
      return {
        get scheduled() { return timer !== undefined; },
        reset() {
          if (timer !== undefined) window.clearTimeout(timer);
          timer = undefined;
          attempts = 0;
        },
        schedule(error) {
          if (timer !== undefined) return;
          if (attempts >= RETRY_DELAYS.length) {
            warn(operation, error);
            return;
          }
          timer = window.setTimeout(() => {
            timer = undefined;
            void run();
          }, RETRY_DELAYS[attempts++]);
        },
      };
    }

    return {
      inject: ['slots', 'connection'],
      apply(ctx) {
        const { slots, connection } = ctx;
        ctx.effect(() => {
          let disposed = false;
          let loading = false;
          let saving = false;
          let restoring = false;
          let warnedAboutSidebar = false;
          let sidebarEntry;
          let store;
          let setPinned;
          let unsubscribePins;
          let previous = new Set();
          let desired; // Undefined until the Host's persisted state has loaded.
          const pending = new Map();
          const loadRetry = retry(load, 'Loading saved pin choices');
          const saveRetry = retry(save, 'Saving pin choices');

          function warnSidebar(error) {
            if (warnedAboutSidebar) return;
            warnedAboutSidebar = true;
            warn('Connecting to the installed sidebar pin state', error);
          }

          function restore() {
            if (!desired || !store) return;
            restoring = true;
            try {
              const current = idSet(store.getSnapshot());
              for (const id of current) if (!desired.has(id)) setPinned(id, true);
              for (const id of desired) if (!current.has(id)) setPinned(id, false);
              previous = idSet(store.getSnapshot());
            } catch (error) {
              warnSidebar(error);
            } finally {
              restoring = false;
            }
          }

          function onPinsChanged() {
            if (restoring || disposed) return;
            let next;
            try {
              next = idSet(store.getSnapshot());
            } catch (error) {
              warnSidebar(error);
              return;
            }
            let changed = false;
            for (const id of new Set([...previous, ...next])) {
              const unpinned = next.has(id);
              if (unpinned === previous.has(id)) continue;
              pending.set(id, unpinned);
              if (unpinned) desired?.add(id);
              else desired?.delete(id);
              changed = true;
            }
            previous = next;
            if (!changed) return;
            if (desired) {
              saveRetry.reset();
              void save();
            } else if (!loadRetry.scheduled) {
              void load();
            }
          }

          function bindSidebar() {
            if (disposed) return;
            try {
              const [entry] = slots.entriesOfSlot('sidebar');
              if (entry === sidebarEntry) return;
              unsubscribePins?.();
              unsubscribePins = undefined;
              sidebarEntry = entry;
              store = undefined;
              setPinned = undefined;
              if (!entry) return;
              // rc.5 private owner face; the public More menu mounts too late.
              const face = entry.inject?.();
              const pinStore = face?.hooks?.entryPins;
              if (typeof face?.setPinned !== 'function'
                || typeof pinStore?.getSnapshot !== 'function'
                || typeof pinStore?.subscribe !== 'function') {
                throw new Error('Unsupported DSH sidebar pin-state interface');
              }
              previous = idSet(pinStore.getSnapshot());
              store = pinStore;
              setPinned = face.setPinned;
              unsubscribePins = store.subscribe(onPinsChanged);
              restore();
            } catch (error) {
              warnSidebar(error);
            }
          }

          async function load() {
            if (disposed || loading || desired) return;
            loading = true;
            try {
              const result = await connection.rpc.call(CHANNEL, 'dsh-sidebar-pins/get', {});
              if (disposed) return;
              if (!result?.ok) throw new Error(result?.error?.message || 'The Host did not load pin choices');
              const saved = idSet(result.value?.unpinned);
              for (const [id, unpinned] of pending) {
                if (unpinned) saved.add(id);
                else saved.delete(id);
              }
              desired = saved;
              loadRetry.reset();
              restore();
              void save();
            } catch (error) {
              if (!disposed) loadRetry.schedule(error);
            } finally {
              loading = false;
            }
          }

          async function save() {
            if (disposed || saving || !desired || pending.size === 0) return;
            const changes = [];
            for (const [id, unpinned] of pending) {
              changes.push({ id, unpinned });
              pending.delete(id);
              if (changes.length === MAX_IDS) break;
            }
            saving = true;
            try {
              const result = await connection.rpc.call(CHANNEL, 'dsh-sidebar-pins/update', { changes });
              if (!result?.ok) throw new Error(result?.error?.message || 'The Host did not save pin choices');
              saveRetry.reset();
            } catch (error) {
              if (!disposed) {
                // Do not retry an old value if it was toggled again in flight.
                for (const { id, unpinned } of changes) {
                  if (!pending.has(id)) pending.set(id, unpinned);
                }
                saveRetry.schedule(error);
              }
              return;
            } finally {
              saving = false;
            }
            void save();
          }

          const unsubscribeSidebar = slots.subscribe('sidebar', bindSidebar);
          const unsubscribeConnection = connection.state.subscribe(() => {
            if (connection.state.getSnapshot() !== 'connected') return;
            loadRetry.reset();
            saveRetry.reset();
            if (desired) void save();
            else void load();
          });
          bindSidebar();
          void load();
          return () => {
            disposed = true;
            unsubscribeSidebar();
            unsubscribePins?.();
            unsubscribeConnection();
            loadRetry.reset();
            saveRetry.reset();
          };
        }, 'dsh-sidebar-pins: persisted sidebar pin choices');
      },
    };
  },
});
