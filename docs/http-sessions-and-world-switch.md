# HTTP transport, concurrent sessions and world switches

## Concurrent MCP sessions (`MCP_TRANSPORT=http`)

The container used to run supergateway in stateful mode, which spawned one
stdio child per MCP session. Every child logged in to FoundryVTT as the same
user, so a second concurrent session broke.

The server now has a native Streamable HTTP transport (`src/http-server.ts`):

- One `FoundryClient`, one Socket.IO connection, one Foundry login per process.
- Each MCP session gets its own MCP `Server` + transport (its own protocol
  state and session id); tool calls from all sessions share the upstream client.
  Socket.IO multiplexes acks, so concurrent calls are safe.
- Idle sessions expire after `MCP_SESSION_TIMEOUT_MS` (default 900000). Beyond
  `MCP_MAX_SESSIONS` (default 64) the least recently used session is evicted.
- `GET /healthz` returns `{ ok, sessions, foundryConnected, world }`.

| Env | Default | Meaning |
| --- | --- | --- |
| `MCP_TRANSPORT` | `stdio` | `http` to serve Streamable HTTP (the Docker image sets `http`) |
| `MCP_HTTP_PORT` / `MCP_HTTP_HOST` / `MCP_HTTP_PATH` | `8000` / `0.0.0.0` / `/mcp` | listener |
| `MCP_SESSION_TIMEOUT_MS` | `900000` | idle session expiry (0 = never) |
| `MCP_MAX_SESSIONS` | `64` | session cap |

In HTTP mode a failed initial Foundry connect (e.g. no world launched) is not
fatal; the world watcher keeps retrying.

## Active world switches (`FOUNDRY_WORLD_POLL_MS`)

`src/foundry/world-watcher.ts` polls FoundryVTT core's unauthenticated
`GET /api/status` every `FOUNDRY_WORLD_POLL_MS` (default 30000, `0` disables
polling) and also checks immediately when socket.io reconnects.

- Same world, link live: nothing happens (stale data after a reconnect is resynced).
- Different world id, or the world was seen down (setup screen/restart): the
  socket and session are dropped, the client logs in again, world data is
  reloaded and the response cache is cleared. No pod restart is needed.
- Reload failures are retried on the next tick.

Socket.IO mode only; REST mode (`FOUNDRY_API_KEY`) has no cached world.
