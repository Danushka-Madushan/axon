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
- Stateless MCP HTTP handler, OAuth metadata and authorization-code flow, S256 PKCE, resource-bound tokens, refresh rotation and revocation.
- Loopback-only HTTP binding, Host/Origin validation, forwarded-header checks and configured-origin CORS.
- Rotating local audit log. File contents, command arguments and bearer tokens are not written to the audit log.

**It is not yet declared production-ready.** The remaining acceptance work is to test real client authorization through a stable ngrok/Cloudflare Tunnel URL, run MCP Inspector and official conformance checks for modern and legacy protocol requests, and complete the remaining security review.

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

The public OAuth issuer/resource are derived from `PUBLIC_URL`. It must be a stable HTTPS **origin only**—no path, query or fragment. A random tunnel URL will not match the configured resource/audience.

Start your tunnel separately and configure it to forward HTTPS traffic to `http://127.0.0.1:3000`. LocalBridge intentionally does not launch or manage the tunnel process. Keep the tunnel URL private until you have completed the OAuth and client verification steps.

## Configuration

The supported environment settings are documented in [`.env.example`](./.env.example).

| Setting | Default | Purpose |
|---|---|---|
| `WORKSPACE_ROOT` | Current working directory | Directory allowed to file tools |
| `PORT` | `3000` | Local HTTP port |
| `PUBLIC_URL` | Required at server startup | Stable HTTPS public origin |
| `READ_ONLY` | `false` | Hides all mutation and execution tools |
| `ENABLE_EXEC` | `false` | Enables the optional command-runner capability |
| `ALLOWED_ORIGINS` | Empty | Exact browser origins permitted to call `/mcp` |
| `ALLOWED_COMMANDS` | `node,npm,python,python3,git,pytest` | Executable name allowlist |
| `DENIED_COMMANDS` | Shells and command wrappers | Additional denied executable names |
| `COMMAND_TIMEOUT_MS` | `30000` | Default command timeout (1–120 seconds) |

CLI overrides are available for root, port, public URL, read-only mode, command execution, allowed/denied commands and command timeout. Run `node dist/main.js --help` to see them.

### Mutation and command approval

OAuth scopes control which tools are registered for a client:

- `workspace:read` is required for MCP access.
- `workspace:write` is required for file mutations.
- `workspace:exec` is required for command execution, and the server must also have `ENABLE_EXEC=true`.

Write and execution actions require a local owner confirmation. Standalone mode asks for the literal word `yes` in the controlling terminal; non-interactive or timed-out prompts are denied. There is no model-side approval mechanism.

Command execution is **not an operating-system sandbox**. An approved command runs as the LocalBridge user and may access files, credentials, processes and network resources available to that account. The allowlist is a policy convenience, not a security boundary. Keep execution disabled unless it is needed and the machine/workspace is trusted.

## Local state and audit data

By default LocalBridge stores state outside the selected workspace, under the current user's home directory:

- `~/.localbridge/oauth/`: hashed access/refresh token records.
- `~/.localbridge/journal/`: bounded undo history.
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

No external client connection has been verified yet. Plan and regional eligibility must be checked against each provider's current requirements before recording a client as supported.

| Client | Connection test | Plan / region requirement | Last tested |
|---|---|---|---|
| ChatGPT | Not tested | Not yet verified | — |
| Google Gemini | Not tested | Not yet verified | — |
| Claude | Not tested | Not yet verified | — |

## Known verification gaps

- No completed end-to-end connection through a real public tunnel yet.
- No client compatibility results recorded for ChatGPT, Gemini or Claude.
- The full 2026-07-28 Conformance Suite is not yet passing; four stateless checks require diagnostic fixture tools, and the Windows conformance runner has a shutdown assertion.
- Dynamic Client Registration fallback is not implemented; the current authorization server advertises Client ID Metadata Document support.
- The future VS Code approval dialog/provider and the P2 process-management/LSP tools are not part of this standalone MVP.

Do not expose an unfinished or unverified server to the public internet.