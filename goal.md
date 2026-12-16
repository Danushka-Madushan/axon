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
* **Web Framework & MCP SDK:** **Hono** (`hono`) explicitly as the HTTP framework paired with `@modelcontextprotocol/server` and `@modelcontextprotocol/hono` (`WebStandardStreamableHTTPServerTransport` / `createMcpHonoApp`), served via `@hono/node-server` on Node.js (and `app.fetch` on Bun when present) over Streamable HTTP (`POST /mcp`).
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
* **Inspection & Search:**
  * `list_files` / `get_tree`: List directory contents or project structure with depth/ignore controls and bounded entry counts.
  * `read_file`: Read UTF-8 text files with optional line ranges (`startLine`, `endLine`) and line numbers; enforce byte/line truncation limits and reject or report metadata for binary files rather than dumping raw bytes.
  * `search_files` / `grep`: Search filenames or text/regex patterns across the workspace with explicit ignore skips and bounded result counts.
* **Editing & Mutations:**
  * `write_file`: Create or overwrite UTF-8 files within the sandbox; require explicit overwrite intent when replacing existing files (or return a clear recoverable error) and report exact line counts written.
  * `edit_file` / `apply_patch`: Perform exact search-and-replace or targeted line edits; require unambiguous target matches (failing with `isError: true` when missing or ambiguous rather than guessing) and return modified line ranges.
  * `delete_file` / `create_directory`: Create directories or remove files/directories inside the sandbox (requiring explicit recursive intent for non-empty directories) and return structured confirmation.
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

## Build Order

1. **Step 1 — Project Scaffold & Strict TypeScript Setup:** Initialize the TypeScript project with strict compiler flags, Zod config/schema validation, Oxlint (`oxlint`), Vitest test runner, Hono + `@modelcontextprotocol/server` + `@modelcontextprotocol/hono` dependencies, CLI/env config parser, and a clean modular layout (`src/core/`, `src/tools/`, `src/transport/`).
2. **Step 2 — Workspace Sandbox, Secret Guard & Path Resolution:** Build canonical path resolution (`path.resolve` + `realpath` ancestor check), workspace boundary enforcement, ignore/secret-file filtering, and unit tests covering `..`, symlinks, out-of-root escapes, and blocked secret files.
3. **Step 3 — Core Inspection & Search Tools:** Implement `list_files`, `read_file` (with line ranges, binary detection, and byte/line caps), and `search_files` / `grep` with fast traversal and bounded output.
4. **Step 4 — Core Editing & Mutation Tools:** Implement `write_file`, `edit_file` (exact/unambiguous matching with modified line range feedback), `create_directory`, and `delete_file`, returning structured results and recoverable tool errors (`isError: true`).
5. **Step 5 — Scoped Command Runner (`run_command`):** Add workspace-locked command execution with timeouts, process-tree cleanup, scrubbed child environment, bounded `stdout`/`stderr`, and policy controls.
6. **Step 6 — Hono Streamable HTTP Server, OAuth 2.1 & Tunnel Verification:** Wire the workspace engine into a Hono MCP Streamable HTTP endpoint (`127.0.0.1:3000/mcp`) with **OAuth 2.1** metadata discovery, PKCE authorization + owner approval gate, resource-bound token verification, and validated public tunnel URLs (`PUBLIC_URL`), then test over ngrok/Cloudflare Tunnel with Gemini, Claude, and ChatGPT.
7. **Step 7 — Hardening & Audit Logging:** Add request/tool audit logging, read-only mode enforcement, token lifecycle/revocation hardening, and refine tool descriptions based on real client tool-calling behavior. *(VS Code extension wrapper comes in a later phase on top of the core engine.)*
