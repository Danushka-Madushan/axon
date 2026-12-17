# LocalBridge

LocalBridge is a local-first Model Context Protocol (MCP) server that exposes one selected development workspace to compatible remote AI clients through a stable HTTPS tunnel. File operations execute on the local machine; the client only needs MCP support.

The authoritative requirements are in [`goal.md`](./goal.md).

## Current status

The local MVP implementation is substantially in place:

- Strict TypeScript 7 / ESM project with Zod 4 configuration validation and Oxlint.
- Workspace-relative path checks, secret/credential filtering, symlink and hard-link rejection, and ignored generated directories.
- Read-only file inspection, search, glob and Git tools.
- Locally approved file creation, edits, moves, deletes and multi-file patches.
- Atomic writes, expected-hash checks and an external bounded undo journal.
- Optional command execution using direct argument arrays, an executable allowlist, a scrubbed environment, output caps and process timeout handling.
- Managed child processes with bounded process counts/output, explicit owner approval, process-tree cleanup on shutdown, local development-server discovery that verifies listening PIDs against the managed process tree, post-approval revalidation, approved loopback HTTP requests and managed-process-only terminal output.
- Workspace-specific shared project context stored outside the project tree, with a 32 KiB limit, credential-pattern checks, stale-hash protection and local approval for updates.
- Optional VS Code extension host adapter for editor/LSP symbols, definitions, references, hovers, active-editor metadata and workspace diagnostics.
- Stateless MCP HTTP handler, OAuth metadata and authorization-code flow, S256 PKCE, resource-bound tokens, refresh rotation and revocation.
- Client ID Metadata Documents (CIMD) as the preferred client identity, with a bounded, persisted Dynamic Client Registration (DCR) compatibility fallback for clients that still require it.
- `offline_access` support for clients that request refresh-token access; access tokens last one hour and refresh grants last up to 30 days with single-use rotation.
- A local owner-approval page for non-interactive/background launches, protected by loopback-only Host/Origin checks and a process-local CSRF token.
- Loopback-only HTTP binding, Host/Origin validation, forwarded-header checks and configured-origin CORS.
- Rotating local audit log. File contents, command arguments and bearer tokens are not written to the audit log.
- Persistent public-client registration records alongside hashed OAuth token records, with automatic migration from the previous token-store format.

**It is not yet declared production-ready.** The Gemini OAuth authorization and MCP tool-discovery flow has been tested successfully through the named Cloudflare Tunnel. The remaining acceptance work includes exercising the full tool set with Gemini, rerunning the protocol suite on a cleanly exiting supported runtime, and completing the remaining security review.

## Requirements

- Node.js 20 or newer.
- npm.
- Git (for the optional Git tools).
- One local project directory to expose.
- A stable HTTPS origin from a reserved ngrok domain, named Cloudflare Tunnel or another trusted tunnel/reverse proxy.

Bun is not required. The current standalone server is served through Node.js and binds only to `127.0.0.1`.

## Development setup (PowerShell)

```powershell
npm install
Copy-Item .env.example .env
# Edit .env and set PUBLIC_URL to your stable HTTPS tunnel origin.
npm run check
npm run build
```

Start LocalBridge from the project directory:

```powershell
node dist/main.js --root "D:\\Projects\\my-project" --port 3000 --public-url "https://your-reserved-domain.example"
```

The local MCP endpoint is:

```
http://127.0.0.1:3000/mcp
```

The public OAuth issuer/resource are derived from `PUBLIC_URL`. For the current named Cloudflare Tunnel, set `PUBLIC_URL=https://localbridge.danushka.me`. It must be a stable HTTPS **origin only**—no path, query or fragment. A random tunnel URL will not match the configured resource/audience.

The Cloudflare Tunnel service should forward `localbridge.danushka.me` to `http://127.0.0.1:3000` without changing the `/mcp`, `/.well-known/*`, `/authorize`, `/token`, `/revoke` or `/register` paths. LocalBridge intentionally does not launch or manage the tunnel process. Keep command execution disabled unless it is required. The tunnel is public, but the MCP endpoint remains protected by OAuth bearer tokens.

## VS Code extension

A separate extension package lives in [`vscode-extension/`](./vscode-extension). It starts the same LocalBridge HTTP/OAuth server from the VS Code extension host and injects the six editor/LSP tools only while the extension is active. The standalone server never imports VS Code and does not expose placeholder editor tools.

Build the standalone package first, install the extension package dependencies, then compile the extension:

```powershell
npm run build
npm install --prefix vscode-extension
npm run build:vscode
```

In an Extension Development Host, run **LocalBridge: Start MCP Server**. Configure `localbridge.publicUrl` and the tunnel to forward to `localbridge.port`. Use **LocalBridge: Stop MCP Server** to shut it down. The extension uses a local Quick Pick for approvals; dismissed or expired approvals are denied. For detailed settings and security behaviour, see [`vscode-extension/README.md`](./vscode-extension/README.md).

`read_terminal` is available only with execution enabled and only returns output from LocalBridge-managed child processes. It never scrapes arbitrary VS Code terminal tabs.

## Configuration

The supported environment settings are documented in [`.env.example`](./.env.example).

| Setting | Default | Purpose |
|---|---|---|
| `WORKSPACE_ROOT` | Current working directory | Directory allowed to file tools |
| `PORT` | `3000` | Local HTTP port |
| `PUBLIC_URL` | Required at server startup | Stable HTTPS public origin |
| `READ_ONLY` | `false` | Disables all mutation and execution tools |
| `ENABLE_EXEC` | `false` | Enables command execution, managed processes and local development-server HTTP tools |
| `ALLOW_MUTATIONS_WITH_READ_SCOPE` | `false` | Allows read-scope clients (such as Gemini) to see mutation tools; each mutation still requires local owner approval |
| `ALLOWED_ORIGINS` | Empty | Exact browser origins permitted to call `/mcp` |
| `ALLOWED_COMMANDS` | `node,npm,python,python3,git,pytest` | Executable name allowlist |
| `DENIED_COMMANDS` | Shells and command wrappers | Additional denied executable names |
| `COMMAND_TIMEOUT_MS` | `30000` | Default command timeout (1–120 seconds) |

CLI overrides are available for root, port, public URL, read-only mode, command execution, allowed/denied commands and command timeout. Run `node dist/main.js --help` to see them.

### Mutation and command approval

OAuth scopes control which tools are registered for a client:

- `workspace:read` is required for MCP access.
- By default, `workspace:write` is also required for file mutation tools. Set `ALLOW_MUTATIONS_WITH_READ_SCOPE=true` for MCP clients that only request `workspace:read` (such as Gemini). This compatibility mode does not grant silent writes: every mutation still requires a fresh local owner approval. `READ_ONLY=true` always disables mutations.
- `workspace:exec` is required for command execution and managed-process/local-server tools, and the server must also have `ENABLE_EXEC=true`.
- `offline_access` may be requested by clients that need refresh tokens. It does not grant workspace access by itself.

Client ID Metadata Documents are preferred by the current MCP specification. The authorization server also exposes `POST /register` as a backward-compatible Dynamic Client Registration (DCR) fallback for older clients; DCR is deprecated in the 2026 specification but remains useful for compatibility. It accepts public clients only, requires authorization-code flow and S256 PKCE, restricts web redirects to HTTPS and native HTTP redirects to loopback, and limits registrations to 30 per five minutes. Client records are persisted outside the workspace, with a bounded capacity.

Access tokens last one hour. Refresh grants last up to 30 days, rotate once per use and become invalid after revocation. Request `offline_access` for clients that need a refresh token.

File changes, shared project-context updates, managed-process start/input/stop operations, HTTP requests to managed local servers, command execution and OAuth consent require a local owner confirmation. A real terminal uses the literal word `yes`. When LocalBridge runs as a background service without a TTY, open `http://127.0.0.1:3000/__local/approvals` **on the same computer** and approve or deny each pending operation. The approval page rejects public tunnel hosts, forwarded requests and cross-origin submissions; requests expire after 60 seconds and are denied on shutdown. There is no model-side approval mechanism.

Command execution is **not an operating-system sandbox**. An approved command runs as the LocalBridge user and may access files, credentials, processes and network resources available to that account. The allowlist is a policy convenience, not a security boundary. Keep execution disabled unless it is needed and the machine/workspace is trusted.

## Local state and audit data

By default LocalBridge stores state outside the selected workspace, under the current user's home directory:

- `~/.localbridge/oauth/`: hashed access/refresh token records.
- `~/.localbridge/journal/`: bounded undo history.
- `~/.localbridge/project-context/`: separate shared context documents keyed to each canonical workspace root.
- `~/.localbridge/audit.jsonl`: local audit events, rotated at a bounded size.

On Windows, the equivalent location is under the current user's home directory. Do not move this state into the exposed workspace. Ordinary workspace tools block `.localbridge`, `.git`, common credential locations and secret-like files.

## Checks

```powershell
npm run typecheck
npm run lint
npm test
npm run check
npm run build
npm audit
```

The tests cover configuration validation, sandbox boundaries, inspection/search, Git path scoping, mutation approval, stale writes, undo conflicts, OAuth/PKCE/token lifecycle, authenticated modern `server/discover`, the 2025 stateless `initialize` / `tools/list` fallback, HTTP Host/Origin/CORS behavior, command policy/timeouts and audit logging.

## Protocol conformance checks

The Inspector CLI has been exercised against the local harness in both modern and legacy protocol modes. `tools/list` passed strict schema validation with no portability warnings; a modern `get_environment` tool call also returned valid structured content.

The official Conformance Suite `0.2.0-alpha.12` is currently needed for the `2026-07-28` protocol revision. Current results:

- `tools-list`: 4/4 checks passed.
- `dns-rebinding-protection`: 2/2 checks passed.
- `server-stateless`: 24/28 checks passed with zero warnings. Four checks cannot be exercised because the suite expects diagnostic fixture tools (`test_missing_capability`, `test_streaming_elicitation` and `test_logging_tool`) that are intentionally not part of LocalBridge's production tool catalogue. This is not a full conformance pass.

On this Windows test machine, the conformance CLI also hit a Node/libuv handle-close assertion after some scenarios had printed successful results. Inspector's tested commands exited cleanly. Re-run on a supported Node runtime and platform before treating these results as final release evidence.

### Running the local-only harness

The harness uses an empty temporary workspace, bypasses OAuth so protocol behavior can be tested independently, and binds only to loopback. It must never be exposed through a public tunnel.

In one PowerShell window:

```powershell
$env:CONFORMANCE_PORT = '3400'
npx tsx scripts/conformance-server.ts
```

In another window:

```powershell
npx --yes @modelcontextprotocol/inspector@latest --cli --protocol-era modern --server-url http://127.0.0.1:3400/mcp --transport http --method tools/list --strict
npx --yes @modelcontextprotocol/inspector@latest --cli --protocol-era legacy --server-url http://127.0.0.1:3400/mcp --transport http --method tools/list --strict
npx --yes @modelcontextprotocol/conformance@alpha server --url http://127.0.0.1:3400/mcp --scenario server-stateless --spec-version 2026-07-28
```

Stop the harness with Ctrl+C when finished.

## Distribution

The package is configured with a `localbridge` executable and a `prepack` build step so it can be distributed as an npm package and invoked through `npx` after publication. It has **not** been published to npm yet. Node.js and a tunnel tool are still required; “no local agent install” means there is no separate agent application to install on the client machine.

## Client compatibility matrix

Gemini has completed the OAuth authorization and MCP tool-discovery flow through the named Cloudflare Tunnel. This confirms the connection path, but does not yet represent full acceptance of every tool or execution mode. ChatGPT and Claude have not been tested. Plan and regional eligibility is also provider-specific:

| Client | Connection test | Plan / region requirement | Last tested |
|---|---|---|---|
| ChatGPT | Not tested | Custom MCP server connections require Business or Enterprise/Edu and are web-only; workspace/admin permissions apply. OpenAI currently lists no geo restriction. | — |
| Google Gemini Apps | OAuth authorization and MCP tool discovery tested; full tool-set acceptance pending | Custom Connected Apps have account, language, history and regional eligibility requirements; check Google's current availability for your account and location. | 2026-12-17 |
| Claude | Not tested | Remote MCP connectors are available on Free, Pro, Max, Ultra, Team and Enterprise; Free is limited to one. Supports CIMD, DCR or a registered OAuth client. | — |

Official client setup references: [ChatGPT custom MCP servers](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt), [Gemini custom Connected Apps](https://support.google.com/gemini/answer/17209137), and [Claude remote MCP connectors](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp).

## Known verification gaps

- Gemini completed OAuth authorization and MCP tool discovery through the named Cloudflare Tunnel; full acceptance of file mutations, managed processes, localhost HTTP and VS Code tools remains pending.
- ChatGPT and Claude have no recorded connection tests yet.
- The full 2026-07-28 Conformance Suite is not yet passing; four stateless checks require diagnostic fixture tools, and the Windows conformance runner has a shutdown assertion.
- Dynamic Client Registration is implemented as a bounded compatibility fallback; Client ID Metadata Documents remain preferred.
- The future VS Code approval dialog/provider and the P2 process-management/LSP tools are not part of this standalone MVP.

Do not expose an unfinished or unverified server to the public internet.