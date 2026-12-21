import { describe, expect, it, vi } from 'vitest';

vi.mock('../../utils/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { type WatchableClient, WorldWatcher } from '../world-watcher.js';

function fakeClient(initialWorld: string | null) {
  const state = {
    serverWorld: initialWorld as string | null,
    loaded: initialWorld,
    connected: initialWorld !== null,
    stale: false,
    reconnects: 0,
    refreshes: 0,
    listener: null as (() => void) | null,
  };
  const client: WatchableClient = {
    fetchServerStatus: async () => ({
      active: state.serverWorld !== null,
      world: state.serverWorld,
    }),
    getLoadedWorldId: () => state.loaded,
    isConnected: () => state.connected,
    isWorldDataStale: () => state.stale,
    hasWorldData: () => state.loaded !== null,
    refreshWorldData: async () => {
      state.refreshes++;
      state.stale = false;
    },
    reconnect: async () => {
      state.reconnects++;
      if (!state.serverWorld) {
        throw new Error('no world');
      }
      state.loaded = state.serverWorld;
      state.connected = true;
      state.stale = false;
    },
    setReconnectListener: (l) => {
      state.listener = l;
    },
  };
  return { client, state };
}

describe('WorldWatcher', () => {
  it('does nothing while the same world stays active', async () => {
    const { client, state } = fakeClient('alpha');
    const clearCaches = vi.fn();
    const w = new WorldWatcher(client, { intervalMs: 0, clearCaches });
    expect(await w.check()).toBe('unchanged');
    expect(state.reconnects).toBe(0);
    expect(clearCaches).not.toHaveBeenCalled();
  });

  it('reloads session and clears caches when the world id changes', async () => {
    const { client, state } = fakeClient('alpha');
    const clearCaches = vi.fn();
    const onWorldChanged = vi.fn();
    const w = new WorldWatcher(client, { intervalMs: 0, clearCaches, onWorldChanged });
    state.serverWorld = 'beta';
    expect(await w.check()).toBe('changed');
    expect(state.reconnects).toBe(1);
    expect(state.loaded).toBe('beta');
    expect(clearCaches).toHaveBeenCalled();
    expect(onWorldChanged).toHaveBeenCalledWith('alpha', 'beta');
  });

  it('reconnects after the world went down, even if the same world returns', async () => {
    const { client, state } = fakeClient('alpha');
    const w = new WorldWatcher(client, { intervalMs: 0, clearCaches: vi.fn() });
    state.serverWorld = null;
    state.connected = false;
    expect(await w.check()).toBe('down');
    state.serverWorld = 'alpha';
    expect(await w.check()).toBe('changed');
    expect(state.reconnects).toBe(1);
    expect(await w.check()).toBe('unchanged');
  });

  it('keeps retrying when the reload fails', async () => {
    const { client, state } = fakeClient('alpha');
    const w = new WorldWatcher(client, { intervalMs: 0, clearCaches: vi.fn() });
    state.serverWorld = 'beta';
    const reconnect = client.reconnect;
    client.reconnect = async () => {
      throw new Error('login failed');
    };
    expect(await w.check()).toBe('down');
    client.reconnect = reconnect;
    expect(await w.check()).toBe('changed');
    expect(state.loaded).toBe('beta');
  });

  it('resyncs stale data for the same world without a full reconnect', async () => {
    const { client, state } = fakeClient('alpha');
    const clearCaches = vi.fn();
    const w = new WorldWatcher(client, { intervalMs: 0, clearCaches });
    state.stale = true;
    expect(await w.check()).toBe('resynced');
    expect(state.refreshes).toBe(1);
    expect(state.reconnects).toBe(0);
    expect(clearCaches).toHaveBeenCalled();
  });

  it('checks immediately on socket reconnect and shares concurrent checks', async () => {
    const { client, state } = fakeClient('alpha');
    const w = new WorldWatcher(client, { intervalMs: 0, clearCaches: vi.fn() });
    w.start();
    state.serverWorld = 'beta';
    const [a, b] = await Promise.all([w.check(), w.check()]);
    expect(a).toBe('changed');
    expect(b).toBe('changed');
    expect(state.reconnects).toBe(1);
    state.serverWorld = 'gamma';
    state.listener?.();
    await vi.waitFor(() => expect(state.loaded).toBe('gamma'));
    w.stop();
    expect(state.listener).toBeNull();
  });
});
