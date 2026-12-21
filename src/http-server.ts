/**
 * @fileoverview Native Streamable HTTP transport with many concurrent MCP
 * sessions sharing ONE upstream FoundryVTT connection.
 *
 * Previously the container ran supergateway in stateful mode, which spawned a
 * separate stdio child — and a separate Foundry login as the same user — per
 * MCP session. FoundryVTT tolerates one socket per user poorly, so a second
 * concurrent MCP session failed. Here every session gets its own MCP `Server`
 * + transport (per-session protocol state), while all of them call into the
 * same `FoundryClient` (Socket.IO multiplexes acks, so concurrent calls are
 * safe).
 */

import { randomUUID } from 'node:crypto';
import { createServer, type Server as HttpServer, type IncomingMessage } from 'node:http';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { logger } from './utils/logger.js';

export interface HttpServerOptions {
  port: number;
  host?: string;
  path?: string;
  healthPath?: string;
  /** Idle sessions are closed after this many ms (0 = never). */
  sessionTimeoutMs?: number;
  /** Maximum concurrent sessions; the oldest idle one is evicted beyond it. */
  maxSessions?: number;
  /** Builds a fresh MCP server for one session. */
  createServer: () => Server;
  /** Extra fields for the health endpoint. */
  health?: () => Record<string, unknown>;
}

interface Session {
  transport: StreamableHTTPServerTransport;
  server: Server;
  lastSeen: number;
}

const MAX_BODY = 4 * 1024 * 1024;

function readJson(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (size === 0) {
        return resolve(undefined);
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

export class McpHttpServer {
  readonly sessions = new Map<string, Session>();
  private http: HttpServer | null = null;
  private sweeper: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly opts: HttpServerOptions) {}

  async listen(): Promise<number> {
    const path = this.opts.path ?? '/mcp';
    const healthPath = this.opts.healthPath ?? '/healthz';
    this.http = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (url.pathname === healthPath) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            sessions: this.sessions.size,
            ...(this.opts.health?.() ?? {}),
          }),
        );
        return;
      }
      if (url.pathname !== path) {
        res.writeHead(404).end('Not found');
        return;
      }
      this.handle(req, res).catch((error: unknown) => {
        logger.error('MCP HTTP request failed', error);
        if (!res.headersSent) {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              error: { code: -32603, message: 'Internal error' },
              id: null,
            }),
          );
        }
      });
    });
    const timeout = this.opts.sessionTimeoutMs ?? 900000;
    if (timeout > 0) {
      this.sweeper = setInterval(() => this.sweep(timeout), Math.min(timeout, 60000));
      this.sweeper.unref?.();
    }
    await new Promise<void>((resolve) => {
      this.http?.listen(this.opts.port, this.opts.host ?? '0.0.0.0', resolve);
    });
    const addr = this.http.address();
    const port = typeof addr === 'object' && addr ? addr.port : this.opts.port;
    logger.info(`MCP Streamable HTTP listening on :${port}${path}`);
    return port;
  }

  private async handle(
    req: IncomingMessage,
    res: import('node:http').ServerResponse,
  ): Promise<void> {
    const header = req.headers['mcp-session-id'];
    const sessionId = Array.isArray(header) ? header[0] : header;
    const body = req.method === 'POST' ? await readJson(req) : undefined;

    if (sessionId) {
      const session = this.sessions.get(sessionId);
      if (!session) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            error: { code: -32001, message: 'Session not found' },
            id: null,
          }),
        );
        return;
      }
      session.lastSeen = Date.now();
      await session.transport.handleRequest(req, res, body);
      return;
    }

    if (req.method === 'POST' && isInitializeRequest(body)) {
      this.evictIfFull();
      const server = this.opts.createServer();
      const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id) => {
          this.sessions.set(id, { transport, server, lastSeen: Date.now() });
          logger.info('MCP session opened', { sessionId: id, sessions: this.sessions.size });
        },
      });
      transport.onclose = () => {
        const id = transport.sessionId;
        if (id && this.sessions.delete(id)) {
          logger.info('MCP session closed', { sessionId: id, sessions: this.sessions.size });
        }
      };
      await server.connect(transport as unknown as Parameters<Server['connect']>[0]);
      await transport.handleRequest(req, res, body);
      return;
    }

    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        jsonrpc: '2.0',
        error: {
          code: -32000,
          message: 'Bad Request: missing session id or not an initialize request',
        },
        id: null,
      }),
    );
  }

  private evictIfFull(): void {
    const max = this.opts.maxSessions ?? 64;
    while (this.sessions.size >= max) {
      let oldest: [string, Session] | null = null;
      for (const entry of this.sessions) {
        if (!oldest || entry[1].lastSeen < oldest[1].lastSeen) {
          oldest = entry;
        }
      }
      if (!oldest) {
        return;
      }
      this.closeSession(oldest[0]);
    }
  }

  private closeSession(id: string): void {
    const s = this.sessions.get(id);
    if (!s) {
      return;
    }
    this.sessions.delete(id);
    void s.transport.close().catch(() => undefined);
    void s.server.close().catch(() => undefined);
  }

  /** Closes sessions idle longer than `timeoutMs`. Exposed for tests. */
  sweep(timeoutMs: number, now = Date.now()): void {
    for (const [id, s] of this.sessions) {
      if (now - s.lastSeen > timeoutMs) {
        logger.info('MCP session expired', { sessionId: id });
        this.closeSession(id);
      }
    }
  }

  async close(): Promise<void> {
    if (this.sweeper) {
      clearInterval(this.sweeper);
    }
    for (const id of [...this.sessions.keys()]) {
      this.closeSession(id);
    }
    await new Promise<void>((resolve) => {
      if (!this.http) {
        return resolve();
      }
      this.http.close(() => resolve());
      this.http.closeAllConnections?.();
    });
  }
}
