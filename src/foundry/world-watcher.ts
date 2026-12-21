/**
 * @fileoverview Detects a switch of the active FoundryVTT world and resets
 * cached state so the MCP server never keeps answering from the old world.
 *
 * FoundryVTT runs one world at a time. When the GM returns to setup and
 * launches another world, the old Socket.IO session is invalid and every
 * cached snapshot (`worldData`, the response cache) describes the old world.
 * Before this watcher those survived until the process restarted.
 *
 * The watcher polls core's `GET /api/status` (cheap, unauthenticated) and also
 * re-checks immediately when socket.io reconnects on its own. On a changed
 * world id, or after the world was seen down, it re-authenticates, reloads
 * world data and clears the response cache.
 */

import { logger } from '../utils/logger.js';

/** The slice of `FoundryClient` the watcher needs (kept small for tests). */
export interface WatchableClient {
  fetchServerStatus(): Promise<{ active: boolean; world: string | null }>;
  getLoadedWorldId(): string | null;
  isConnected(): boolean;
  isWorldDataStale(): boolean;
  hasWorldData(): boolean;
  refreshWorldData(): Promise<void>;
  reconnect(): Promise<void>;
  setReconnectListener?(listener: (() => void) | null): void;
}

export type WorldCheckResult = 'skipped' | 'unchanged' | 'resynced' | 'changed' | 'down';

export interface WorldWatcherOptions {
  /** Poll interval in ms; 0 disables polling (reconnect trigger still works). */
  intervalMs: number;
  /** Clears every response/result cache. */
  clearCaches: () => void;
  /** Fired after the client was reloaded for a different world. */
  onWorldChanged?: (previous: string | null, current: string) => void;
}

export class WorldWatcher {
  private timer: ReturnType<typeof setInterval> | null = null;
  private inFlight: Promise<WorldCheckResult> | null = null;
  /** True once the server was seen without an active world / unreachable. */
  private sawDown = false;

  constructor(
    private readonly client: WatchableClient,
    private readonly options: WorldWatcherOptions,
  ) {}

  start(): void {
    this.client.setReconnectListener?.(() => {
      void this.check();
    });
    if (this.options.intervalMs > 0 && !this.timer) {
      this.timer = setInterval(() => {
        void this.check();
      }, this.options.intervalMs);
      this.timer.unref?.();
    }
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.client.setReconnectListener?.(null);
  }

  /** Runs one check; concurrent callers share the in-flight check. */
  check(): Promise<WorldCheckResult> {
    if (this.inFlight) {
      return this.inFlight;
    }
    this.inFlight = this.runCheck()
      .catch((error: unknown) => {
        logger.warn('World check failed', {
          error: error instanceof Error ? error.message : String(error),
        });
        this.sawDown = true;
        return 'down' as const;
      })
      .finally(() => {
        this.inFlight = null;
      });
    return this.inFlight;
  }

  private async runCheck(): Promise<WorldCheckResult> {
    const status = await this.client.fetchServerStatus();
    if (!status.active || !status.world) {
      if (!this.sawDown) {
        logger.warn('FoundryVTT has no active world (setup screen or unreachable)');
      }
      this.sawDown = true;
      return 'down';
    }

    const loaded = this.client.getLoadedWorldId();
    const sameWorld = loaded !== null && loaded === status.world;

    if (sameWorld && !this.sawDown && this.client.isConnected()) {
      if (this.client.isWorldDataStale()) {
        await this.client.refreshWorldData();
        this.options.clearCaches();
        logger.info('World data resynced after reconnect', { world: status.world });
        return 'resynced';
      }
      return 'unchanged';
    }

    // Different world, world restarted, or no live session: start fresh.
    logger.info('Active FoundryVTT world changed or restarted — reloading', {
      previous: loaded,
      current: status.world,
    });
    this.options.clearCaches();
    await this.client.reconnect();
    this.options.clearCaches();
    this.sawDown = false;
    const current = this.client.getLoadedWorldId() ?? status.world;
    if (current !== loaded) {
      this.options.onWorldChanged?.(loaded, current);
    }
    return 'changed';
  }
}
