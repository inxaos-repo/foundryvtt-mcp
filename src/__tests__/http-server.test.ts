import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../utils/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { McpHttpServer } from '../http-server.js';

// Shared "upstream" state, like the single FoundryClient in production.
let upstreamCalls = 0;

function makeServer(): Server {
  const s = new Server({ name: 't', version: '0' }, { capabilities: { tools: {} } });
  s.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [{ name: 'ping', inputSchema: { type: 'object' } }],
  }));
  s.setRequestHandler(CallToolRequestSchema, async () => {
    upstreamCalls++;
    await new Promise((r) => setTimeout(r, 20));
    return { content: [{ type: 'text', text: `pong ${upstreamCalls}` }] };
  });
  return s;
}

let srv: McpHttpServer | null = null;
afterEach(async () => {
  await srv?.close();
  srv = null;
});

async function connect(port: number): Promise<Client> {
  const c = new Client({ name: 'c', version: '0' });
  await c.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
  return c;
}

describe('McpHttpServer', () => {
  it('serves several concurrent MCP sessions over one shared backend', async () => {
    const create = vi.fn(makeServer);
    srv = new McpHttpServer({ port: 0, host: '127.0.0.1', createServer: create });
    const port = await srv.listen();
    const clients = await Promise.all([connect(port), connect(port), connect(port)]);
    expect(srv.sessions.size).toBe(3);
    expect(create).toHaveBeenCalledTimes(3);
    const results = await Promise.all(
      clients.map((c) => c.callTool({ name: 'ping', arguments: {} })),
    );
    for (const r of results) {
      expect((r.content as Array<{ text: string }>)[0]?.text).toMatch(/^pong/);
    }
    await Promise.all(clients.map((c) => c.close()));
  });

  it('reports health and session count', async () => {
    srv = new McpHttpServer({
      port: 0,
      host: '127.0.0.1',
      createServer: makeServer,
      health: () => ({ world: 'alpha' }),
    });
    const port = await srv.listen();
    const c = await connect(port);
    const body = await (await fetch(`http://127.0.0.1:${port}/healthz`)).json();
    expect(body).toMatchObject({ ok: true, sessions: 1, world: 'alpha' });
    await c.close();
  });

  it('rejects unknown session ids with 404 and expires idle sessions', async () => {
    srv = new McpHttpServer({ port: 0, host: '127.0.0.1', createServer: makeServer });
    const port = await srv.listen();
    const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-session-id': 'nope',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(res.status).toBe(404);
    await connect(port);
    expect(srv.sessions.size).toBe(1);
    srv.sweep(1000, Date.now() + 5000);
    expect(srv.sessions.size).toBe(0);
  });

  it('evicts the least recently used session beyond maxSessions', async () => {
    srv = new McpHttpServer({
      port: 0,
      host: '127.0.0.1',
      createServer: makeServer,
      maxSessions: 2,
    });
    const port = await srv.listen();
    await connect(port);
    await connect(port);
    await connect(port);
    expect(srv.sessions.size).toBe(2);
  });
});
