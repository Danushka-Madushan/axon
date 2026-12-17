# LocalBridge — Project Goal

## Overview

**LocalBridge** is a local-first Model Context Protocol (MCP) server that turns a selected local project directory into a workspace capability layer and exposes that MCP endpoint over the public internet (via tunnels such as **ngrok** or **Cloudflare Tunnel**).

Its purpose is to turn any MCP-compatible web chat or cloud assistant—such as **ChatGPT**, **Google Gemini**, or **Claude**—into a capable coding agent on your local machine **without requiring you to download or install a dedicated local agent application** onto your PC. The AI uses the MCP tools exposed by LocalBridge to inspect files, search code, make edits, and run checks directly against your chosen workspace.

---

## Core Objectives

1. **Zero Local Agent Install on the Client Side:** Let users work from web/cloud AI interfaces (ChatGPT, Gemini, Claude, or other MCP-capable clients) while code execution and file mutations happen against a local directory through MCP.
2. **Workspace-as-Code-Editor Tools:** Expose clean, deterministic filesystem, search, editing, and command execution tools scoped to a configured target directory.
3. **Public Tunnel Exposure:** Run a local HTTP/HTTPS-compatible MCP transport (such as Streamable HTTP) that can be safely published over ngrok, Cloudflare Tunnel, or a reverse proxy.
4. **Strict Security & Sandboxing:** Prevent path traversal, unauthorized network access, or accidental edits outside the target workspace.
5. **Type Safety & High Performance:** Enforce strict compile-time and runtime type safety across all schemas, tool inputs/outputs, and config, while keeping file reads, searches, edits, and command execution fast and low-overhead.

---

## Recommended Tech Stack (Type-Safe & Performance-First)

* **Language & Compiler:** **TypeScript** (strict mode: `strict: true`, `noUncheckedIndexedAccess: true`, `exactOptionalPropertyTypes: true`) compiled to native ESM JavaScript.
* **Runtime & Process Execution:** **Node.js** as the primary baseline runtime (since not every user has Bun installed), with **Bun** supported as an optional fast local runtime when available. Use portable `node:fs/promises`, `node:path`, and `node:child_process` (`execFile` or `spawn` without shell injection) plus standard Web/Node server adapters so the codebase runs cleanly on both Node.js and Bun and remains compatible with a future VS Code extension host.
* **Web Framework & MCP SDK:** **Hono** (`hono`) explicitly as the HTTP framework paired with `@modelcontextprotocol/server` and `@modelcontextprotocol/hono` (SDK v2 `createMcpHandler` / `createMcpHonoApp`, Zod `^4.2`, Node.js 20+), served via `@hono/node-server` on Node.js (and `app.fetch` on Bun when present) over Streamable HTTP (`POST /mcp`).
* **Runtime Schema & Validation:** **Zod** (`zod` v4) for strict tool input/output schemas, environment configuration parsing, and inferred TypeScript types (`z.infer<typeof schema>`).
* **Authentication & Security:** **OAuth 2.1** MCP authorization flow (protected resource metadata, authorization server metadata/flow with PKCE, token validation, and strict resource/audience binding) paired with Hono auth middleware, origin/header checks, and rate limiting.
* **Linting & Static Checks:** **Oxlint** (`oxlint`) for fast Rust-backed TypeScript/JavaScript linting (run via Node/`npx` or `npm` scripts by default, with `bunx oxlint` / `bun run` optional when Bun is available), paired with strict `tsc --noEmit`.
* **Search & File Traversal Performance:** Fast directory walking with explicit skip lists (`node_modules`, `.git`, `dist`, `build`, binary/secret files) and ripgrep (`rg`) or bounded regex/streaming search where available, with byte/line truncation limits so large repos never stall the server or blow up model context.
* **Testing:** **Vitest** (or `node:test`) for unit and sandbox-escape tests.
* **Future Upgrade Path (Deferred):** **VS Code Extension API** (`vscode`) reusing the exact same workspace engine package/module without duplicating core filesystem or command logic.

---

## How It Needs to Be Built

### 1. Workspace Sandboxing & Path Resolution
* Accept a target workspace root (`--root` / `WORKSPACE_ROOT`) at startup.
* Canonicalize every file path using `path.resolve` and `fs.realpath` (including for non-existent target files by resolving the nearest existing ancestor).
* Reject any path that resolves outside the workspace root so symlinks or `..` segments cannot escape the project folder.
* Ignore heavy or sensitive directories by default in tree/search outputs (such as `node_modules`, `.git`, build artifacts, and secret/credential files unless explicitly allowed).

### 2. Core MCP Toolset & Behavioral Contracts
Design focused, deterministic MCP tools with strict Zod input/output schemas, clear descriptions, and recoverable tool errors (`isError: true`) with actionable fix hints whenever a path, line range, match count, or command policy fails:
* **Inspection & Search:** (full tool list in section 12)
  * `list_files` / `get_tree`: List directory contents or project structure with depth/ignore controls and bounded entry counts.
  * `read_file`: Read UTF-8 text files with optional line ranges (`startLine`, `endLine`) and line numbers; enforce byte/line truncation limits and reject or report metadata for binary files rather than dumping raw bytes.
  * `search_file`: Search filenames or text/regex patterns across the workspace with explicit ignore skips and bounded result counts.
* **Editing & Mutations:**
  * `write_file`: Overwrite existing UTF-8 files within the sandbox (new files use `create_file`); report exact line counts written.
  * `edit_file` / `apply_patch`: Perform exact search-and-replace or targeted line edits; require unambiguous target matches (failing with `isError: true` when missing or ambiguous rather than guessing) and return modified line ranges.
  * `delete_file` / `delete_directory` / `create_directory`: Create directories, delete files, or delete directories inside the sandbox (requiring explicit recursive intent for non-empty directories) and return structured confirmation.
* **Execution & Verification:**
  * `run_command`: Execute scoped commands with `cwd` locked to the canonicalized workspace root, explicit timeouts, full process-tree cleanup on timeout/abort, environment variable scrubbing (stripping sensitive host/secret env vars), and bounded `stdout`/`stderr` output. Prefer structured/non-shell execution where possible or strict policy checks so commands stay safe and predictable.

### 3. Transport, OAuth 2.1 & Public Tunneling
* Run the Hono MCP Streamable HTTP server on loopback (`127.0.0.1:3000` at `/mcp`) so it is never exposed directly on all network interfaces without a tunnel/proxy.
* Support tunneling over **ngrok** or **Cloudflare Tunnel** so web MCP clients can reach LocalBridge over HTTPS; resolve/validate the public origin via explicit public URL configuration (`PUBLIC_URL`) and strict `Host` / forwarded-host validation rather than trusting arbitrary spoofed headers.
* Act as a self-contained local OAuth 2.1 authorization server for single-owner/personal MCP access: serve protected resource and authorization server metadata, require PKCE (`S256`) on authorization requests, gate consent/approval behind an explicit local owner confirmation/passcode step, issue short-lived resource-bound access tokens (plus refresh handling), and validate every `/mcp` request against resource/audience binding (`WWW-Authenticate` challenge on `401`).
* Keep logs strictly separated from protocol responses (never pollute stdio or HTTP MCP message streams with stray console output).

### 4. Secret Guardrails, Policy Controls & Observability
* **Sensitive & Secret Files:** Block access to high-risk secret/credential files (such as `.env` files, private keys/certs, or credential stores) by default via canonical path/name checks, with explicit opt-in configuration only when intentionally needed.
* **Policy Controls:** Support read-only mode (disabling file mutations and `run_command`) plus command allowlists/denylists and bounded output caps to protect both the host machine and the model's context window.
* **Observability:** Log tool invocations, timestamps, canonicalized target paths, command exit codes, and auth events locally for auditing and debugging.

### 5. CLI & Configuration Ergonomics
* Support clean startup via CLI flags (`--root`, `--port`, `--public-url`, `--read-only`) and environment variables validated with Zod at startup, keeping tunnel process launch simple/separate (or optional) so users can run `ngrok` or `cloudflared` cleanly against the local loopback port.

---

## Additional Requirements (MCP spec 2026-07-28 review)

### 6. Protocol Conformance
* Target MCP `2026-07-28`: stateless requests with no `initialize` handshake or `Mcp-Session-Id`; implement `server/discover` (the SDK handler provides it).
* Keep the SDK's default stateless fallback for 2025-era clients, since client support varies.
* Do not keep per-connection state. Any cross-call state (e.g. a process ID) is passed as an explicit tool argument.
* Keep the `tools/list` order and content deterministic.
* Validate the `Origin` header as well as `Host` (DNS rebinding protection).

### 7. Tool Design
* Set `title`, `readOnlyHint`, `destructiveHint`, `idempotentHint` and `openWorldHint` on every tool. These are hints for clients, not a security control.
* Return `structuredContent` matching `outputSchema`, plus a short text form for older clients.
* Paginate or truncate large results and say how to fetch the rest. Keep results well under 150,000 characters.
* Bound every call with a timeout below 240 s (Claude's hosted limit). Longer jobs need start / read output / stop tools (later phase).
* `read_file` returns a content hash; `write_file` and `edit_file` accept an expected hash and reject stale writes. Writes are atomic (temp file, then rename).

### 8. OAuth Details
* Serve Protected Resource Metadata (RFC 9728) and Authorization Server Metadata (RFC 8414).
* Client registration: support Client ID Metadata Documents (advertise `client_id_metadata_document_supported: true` and `none` in `token_endpoint_auth_methods_supported`), with Dynamic Client Registration as a deprecated fallback.
* Guard metadata document fetching against SSRF (HTTPS only, no private addresses, size and time limits).
* Exact-match redirect URIs (e.g. `https://claude.ai/api/mcp/auth_callback`); allow loopback redirects for native clients.
* Return `iss` in authorization responses (RFC 9207).
* Define token lifetimes, refresh rotation, revocation, and where tokens and signing keys are stored (outside the workspace, owner-only permissions).
* OAuth needs a stable public URL. Document a reserved ngrok domain or a named Cloudflare Tunnel; random URLs break token audience binding.

### 9. Threat Model
* `run_command` is **not** sandboxed by `cwd`: a command can read or change anything the OS user can, including blocked secret files, and can use the network. It is disabled by default and enabled by an explicit flag. Stronger isolation (container or OS sandbox) is a later option.
* Treat workspace content as untrusted: it can carry prompt injection that drives tool calls.
* Protect LocalBridge's own config, tokens and audit log from all file tools.
* Redact tokens and secrets from logs.
* Rate-limit authorization and token endpoints, and lock out repeated wrong passcodes.

### 10. Testing & Acceptance
* Test with MCP Inspector and the official conformance suite, on both modern and 2025-era requests.
* Add tests for OAuth failures (wrong audience, expired token, bad PKCE, bad redirect URI), stale writes, output caps and command timeouts.
* Keep a client compatibility table (Claude, ChatGPT, Gemini) with plan requirements and last tested date. Custom MCP support depends on plan and region.
* MVP is done when a fresh user can start LocalBridge, connect through a tunnel with OAuth, then read, search and edit a file, and every sandbox escape test passes.

### 11. Distribution & Scope
* Ship as an npm package runnable with `npx`. "No local agent install" means no separate agent app; Node.js and a tunnel tool are still required.
* Support Windows, macOS and Linux, including path case sensitivity, Windows junctions and process-tree termination.
* Out of scope for MVP: multiple users, multiple workspaces, MCP resources and prompts, git write operations (commit, push, checkout).

### 12. Tool Catalog
This is the authoritative tool list. It replaces the shorter list in section 2 where they differ. **Phase:** `MVP` or `P2` (after MVP). **Gate:** what must be true before a call runs.

| Tool | Purpose | Phase | Gate |
|---|---|---|---|
| `list_files` | List a directory or tree with depth limits | MVP | none |
| `read_file` | Read a file, with line offset and limit | MVP | sensitive paths need approval |
| `search_file` | Search text or regex across the workspace | MVP | sensitive scoped search needs approval |
| `glob_files` | Find files by glob pattern | MVP | none |
| `get_workspace_info` | Workspace root, layout, project type | MVP | none |
| `get_environment` | Safe OS and runtime metadata, no env values | MVP | none |
| `write_file` | Overwrite an existing file | MVP | write |
| `edit_file` | Exact text replacement | MVP | write |
| `apply_patch` | Begin/End Patch across files, all or nothing | MVP | write |
| `create_file` | Create a new file; fail if it exists | MVP | write |
| `create_directory` | Create a folder | MVP | write |
| `move_path` | Move or rename a file or folder; no silent overwrite | MVP | write |
| `delete_file` | Delete one file | MVP | write + approval |
| `delete_directory` | Delete a folder and contents; never the root | MVP | write + approval |
| `undo_edit` | Revert the last LocalBridge file change | MVP | write |
| `git_status` | Working tree status | MVP | none |
| `git_branch` | Show branches (read-only) | MVP | none |
| `git_diff` | Unstaged diff | MVP | sensitive paths need approval |
| `git_staged_diff` | Staged diff | MVP | sensitive paths need approval |
| `git_log` | Commit history, bounded | MVP | none |
| `git_show` | Show a commit | MVP | sensitive paths need approval |
| `run_command` | Run a finite shell command | MVP | exec |
| `run_tests` | Run the detected test command | MVP | exec |
| `start_process` | Start a long-running process | P2 | exec |
| `read_process_output` | Read output of a managed process | P2 | exec |
| `send_process_input` | Write to stdin of a managed process | P2 | exec |
| `stop_process` | Stop a managed process | P2 | exec |
| `list_processes` | List managed processes | P2 | exec |
| `list_local_servers` | Ports opened by managed processes | P2 | exec |
| `http_request` | HTTP request to localhost only | P2 | exec |
| `get_project_context` | Read shared project context | P2 | none |
| `update_project_context` | Update shared project context | P2 | write |
| `lsp_document_symbols` | List symbols in a file | P2 (VS Code) | none |
| `lsp_go_to_definition` | Find a definition | P2 (VS Code) | none |
| `lsp_find_references` | Find references | P2 (VS Code) | none |
| `lsp_hover` | Type and docs for a symbol | P2 (VS Code) | none |
| `get_active_editor` | Active file, selection, cursor | P2 (VS Code) | none |
| `get_diagnostics` | Problems from language services | P2 (VS Code) | none |
| `read_terminal` | Recent output of managed processes and terminal | P2 (VS Code) | exec |

**Implementation status (2026-12-17):** All 39 catalog entries now have implementations. The 33 standalone-capable tools are registered by the HTTP server according to their OAuth/configuration gates. The six editor/LSP tools are injected only by the optional VS Code extension host adapter. `read_terminal` intentionally returns LocalBridge-managed process output only; arbitrary VS Code terminal tabs are not scraped. The extension bundle compiles, but a real Extension Development Host smoke test remains part of acceptance testing.

### 13. Tool Rules
* **Gates:** `write` is disabled in read-only mode. `exec` is disabled by default and in read-only mode. Disabled tools are not listed.
* **Approval:** the owner approves locally (terminal prompt in standalone mode, dialog in VS Code). No answer within the tool timeout means deny. The model cannot approve its own request. Define which writes can be pre-approved for a session.
* **VS Code tools:** these need the extension host, so they are only listed when LocalBridge runs inside VS Code.
* **Git:** apply secret-file blocking to diff and history output. Disable external diff tools, textconv and pagers, and never pass model input as git options.
* **Undo:** keep a bounded journal outside the workspace. It covers LocalBridge file tools only, not changes made by commands. Refuse to undo if the file changed since.
* **HTTP:** loopback only, no redirects off loopback, never LocalBridge's own port, with time and size limits.
* **Processes:** only manage processes LocalBridge started; cap their number and buffered output; stop them all on shutdown.
* **Project context:** size-limited, contains no secrets, and is treated as untrusted input by later sessions.

---

### 14. Edge Cases & Tool Combinations
These rules override earlier sections where they differ. Each one needs a test.

**Bypass prevention**
* Gates follow the effect, not the tool name: a delete or move inside `apply_patch` needs the same approval as `delete_file` or `move_path`.
* Secret paths are blocked by default. "Needs approval" in section 12 applies only to paths the owner has opted in.
* `move_path`, `delete_directory` and `apply_patch` check every source and destination, including nested files, so a secret cannot be renamed and then read.
* File tools cannot write inside `.git/`. Writes to files that can trigger execution (`.vscode/tasks.json`, `package.json` scripts, CI and hook configs) always need approval.
* With `exec` enabled, an edited test script makes `run_tests` as powerful as `run_command`. Command allowlists are a convenience, not a sandbox.
* Reject hard links to files outside the policy where detectable, plus Windows alternate data streams, device names and UNC paths. Match secret names case-insensitively.
* Diagnostics, active editor and terminal output are filtered to the workspace and secret rules. `read_terminal` returns managed processes only.
* `http_request` reaches only ports opened by managed processes unless the owner approves another.

**Concurrency, retries & restarts**
* Serialize mutations per path. Multi-path operations lock all paths in a fixed order.
* Every change to an existing file (`write_file`, `edit_file`, `apply_patch`, `move_path`, `delete_file`) checks the expected hash when supplied; it is required for `write_file`. The hash covers the whole file, even on a partial read.
* Re-check paths and hashes after approval and just before writing. An approval is bound to the exact arguments and is used once.
* A retried call must not apply twice. A patch already applied or a file already created returns a clear error.
* A cancelled or timed-out call leaves no pending approval, partial file or orphan process.
* After a restart, old process IDs return a clear "not found". `apply_patch` recovers or rolls back an interrupted run from its journal.

**Undo**
* One tool call is one undo step, including multi-file patches, moves and directory deletes.
* If a delete is too large to journal, say so in the approval prompt and mark it as not undoable.

**Content & environment**
* `edit_file` and `apply_patch` preserve BOM, line endings, final newline and file mode. Non-UTF-8 files are rejected, not re-encoded.
* Handle empty files, very long lines, out-of-range offsets, FIFOs and sockets, permission errors and a full disk.
* Git tools: return clear errors when Git is missing or the folder is not a repository. If the root is inside a larger repository, limit output to the root.
* Disabled tools are rejected at call time too, because clients may cache the tool list.

---

## Build Order

1. **Step 1 — Project Scaffold & Strict TypeScript Setup:** Initialize the TypeScript project with strict compiler flags, Zod config/schema validation, Oxlint (`oxlint`), Vitest test runner, Hono + `@modelcontextprotocol/server` + `@modelcontextprotocol/hono` dependencies, CLI/env config parser, and a clean modular layout (`src/core/`, `src/tools/`, `src/transport/`).
2. **Step 2 — Workspace Sandbox, Secret Guard & Path Resolution:** Build canonical path resolution (`path.resolve` + `realpath` ancestor check), workspace boundary enforcement, ignore/secret-file filtering, and unit tests covering `..`, symlinks, out-of-root escapes, and blocked secret files.
3. **Step 3 — Core Inspection & Search Tools:** Implement `list_files`, `read_file` (with line ranges, binary detection, and byte/line caps), and `search_file` / `glob_files` with fast traversal and bounded output, plus the read-only git tools, `get_workspace_info` and `get_environment`.
4. **Step 4 — Core Editing & Mutation Tools:** Implement `write_file`, `edit_file` (exact/unambiguous matching with modified line range feedback), `create_directory`, `create_file`, `apply_patch`, `move_path`, `delete_file`, `delete_directory` and `undo_edit`, with the approval flow, returning structured results and recoverable tool errors (`isError: true`).
5. **Step 5 — Scoped Command Runner (`run_command`):** Add workspace-locked command execution with timeouts, process-tree cleanup, scrubbed child environment, bounded `stdout`/`stderr`, and policy controls.
6. **Step 6 — Hono Streamable HTTP Server, OAuth 2.1 & Tunnel Verification:** Wire the workspace engine into a Hono MCP Streamable HTTP endpoint (`127.0.0.1:3000/mcp`) with **OAuth 2.1** metadata discovery, PKCE authorization + owner approval gate, resource-bound token verification, and validated public tunnel URLs (`PUBLIC_URL`), then test over ngrok/Cloudflare Tunnel with Gemini, Claude, and ChatGPT.
7. **Step 7 — Hardening & Audit Logging:** Add request/tool audit logging, read-only mode enforcement, token lifecycle/revocation hardening, and refine tool descriptions based on real client tool-calling behavior. *(P2 tools from section 12 follow, then the VS Code extension wrapper and its tools on top of the core engine.)*
