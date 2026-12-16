# Notion MCP Bridge

**Connect existing MCP servers to ChatGPT through Notion.**

A self-hosted, provider-independent command transport for users who cannot connect a custom MCP server directly. No LLM API key, per-tool adapter, or inference in the bridge.

```mermaid
flowchart LR
  A[ChatGPT / official Notion connector] <--> B[Private Notion Command Inbox]
  B <--> C[Bridge / durable SQLite receipts]
  C <--> D[Remote MCP]
  C <--> E[Local stdio MCP]
```

**Status: self-hosted 0.2.0, not yet a published npm package.** Native MCP is faster when available. This project is independent of Notion and OpenAI and does not change subscription entitlements. Availability depends on a Notion connector with create/fetch access to the private inbox.

## Quick start

Requirements: Node.js 24+, a Notion internal integration with read/insert/update access to a private parent page, and a working MCP configuration. Never share the inbox with untrusted users.

```sh
git clone https://github.com/api0404/notion-mcp-bridge.git
cd notion-mcp-bridge
npm install
npm run build
export NOTION_TOKEN='your-integration-token'
node dist/cli.js init
node dist/cli.js start
```

The wizard imports an existing JSON file with an `mcpServers` object, discovers tools, asks which exact names to enable, and provisions a private Notion root with Command Inbox, LLM Instructions, Personal Instructions and Connected Servers. For an OAuth server first configure `oauth: {}` and follow the authentication steps below. Open the generated LLM Instructions in ChatGPT using its Notion connector and ask it to discover available servers and tools.

For a zero-side-effect local example copy `bridge.example.json` to `bridge.json`, set the actual parent page ID, run `node dist/cli.js provision`, then `start`. The bundled fixture runs an echo MCP server.

## Configuration

```json
{
  "notion": {
    "parentPageId": "your-parent-page-id",
    "token": "${NOTION_TOKEN}"
  },
  "mcpServers": {
    "local": {
      "command": "node",
      "args": ["examples/echo-server.mjs"],
      "allowTools": ["echo"]
    },
    "remote": {
      "url": "https://your-server.example/mcp",
      "headers": {"Authorization": "Bearer ${MCP_TOKEN}"},
      "allowTools": ["get_status"]
    }
  }
}
```

Use `node dist/cli.js inspect [server]` to see the full upstream tool catalog locally. Exact tool names are mandatory; empty lists deny all. Add exact resource URIs to `allowResources` and prompt names to `allowPrompts`. These permissions are independent of tool annotations. Configuration is trusted local operator input: do not import untrusted commands. Send SIGHUP to reload exact allowlists while idle; restart for other configuration changes. Only explicitly specified environment variables plus the SDK's safe stdio environment are passed to child servers. HTTPS is required for remote URLs; HTTP is allowed for loopback only.

Environment placeholders use the literal syntax `${NAME}`. Relative paths are resolved from the config directory. Keep config and state private, never commit credentials.

### OAuth (interactive)

For an HTTP server, replace Authorization headers with `"oauth": {}` (optional `scope` and loopback `redirectUrl`). Generate and persist a local encryption key in the environment:

```sh
export BRIDGE_OAUTH_KEY="$(openssl rand -base64 32)"
node dist/cli.js auth remote
```

Open the printed authorization URL and paste the final loopback callback URL into the local CLI. The browser may show connection refused; the URL still contains the callback parameters. The bridge validates the state and lets the SDK exchange the code, store encrypted credentials and refresh tokens. Keep the same key across runs. Stop the worker before reauthorizing. Servers that disallow loopback clients or dynamic client registration are not supported by this initial flow. Never paste callbacks or tokens into Notion or ChatGPT.

### Docker

Build locally. Put `bridge.json` and any required local server files under `bridge-data/`; ensure UID 1000 can read/write that directory. Set `NOTION_TOKEN` and any upstream secrets in an untracked `.env`. Provision once, then start.

```sh
docker compose build
docker compose run --rm bridge provision
docker compose up -d
```

For stdio servers, the command and its dependencies must exist inside the container. Use the local Node installation or extend the Docker image for other runtimes. The echo fixture is included in the repository; copy it into the mounted config directory for Docker.

## Protocol

ChatGPT creates a row in Command Inbox with Name, Arguments (JSON), Submitted=true, optionally Status=Pending. It fetches that row directly until Submitted=false. No connector SQL queries.

```json
{"requestId":"8647cf8e-6b3a-42ef-93f7-d26756b678d2","method":"bridge/list","params":{}}
```

```json
{"requestId":"789d03c1-5b58-462b-bafa-462612a12412","server":"local","method":"tools/call","params":{"name":"echo","arguments":{"message":"Hello from ChatGPT"}}}
```

Discover full input/output schemas using `tools/list`; optionally select names with `params.names`. The bridge forwards standard MCP calls through the official SDK. See [protocol reference](docs/protocol.md).

## Operations and discovery

Use `bridge/search` with `{"query":"keyword"}` to find approved tools across servers; `tools/list` accepts `compact:true` and returns schema/catalog fingerprints. MCP catalog pages are traversed with a bounded cursor guard. Use `bridge/status`, `bridge/diagnostics` (optional days, 1–365), or `node dist/cli.js diagnostics` for operational metrics. Set `diagnosticsPage:true` and rerun provision to create a managed Notion summary. Set `cleanup:{"enabled":true,"readDays":1,"writeDays":7,"errorDays":30}` to opt into bounded Notion Trash cleanup. Configure `serverConcurrency` (default 1) alongside global concurrency.

## Security and reliability

- Private single-operator instance. Anyone who can submit to the inbox can invoke enabled tools. The bridge cannot identify the ChatGPT user from a Notion row.
- Explicit allowlists, no wildcard permission, no remote server configuration or shell execution from the inbox. Approved upstream tools can still be dangerous.
- SQLite claims a request ID before forwarding and stores its result before acknowledgement. Same-ID replays return the original result, conflicts are rejected. Pre-dispatch reservations can be recovered safely; a crash or transport failure after dispatch can have an unknown outcome; no automatic upstream retry. Expiry preserves ID tombstones.
- OAuth credentials encrypted locally with AES-256-GCM. Tool outputs are persisted in SQLite and Notion, so only expose data appropriate for both systems.
- Polling works without public endpoints; optional HMAC-signed webhooks accelerate delivery. See [operations](docs/operations.md).
- No claim of exactly-once execution across arbitrary MCP servers. No sampling, elicitation, interactive MCP Apps or arbitrary binary transport in this MVP. Notion latency and connector availability are outside the bridge's control.

## Development

```sh
npm install
npm test
```

Tests include a real stdio MCP fixture, allowlist, receipt replay/conflicts, recovery, large-result paging, Unicode chunking and webhook signatures. Live Notion and remote HTTP/OAuth acceptance require an actual configured integration.

MIT
