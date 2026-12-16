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
* **Runtime & Process Execution:** **Node.js** (or **Bun** where supported; `node:fs/promises`, `node:path`, `node:child_process` / `execFile` or `spawn` without shell injection) for predictable local I/O, low startup overhead, and clean future VS Code extension host compatibility.
* **MCP SDK:** Official MCP TypeScript SDK (`@modelcontextprotocol/server` and HTTP adapter such as `@modelcontextprotocol/node` or `@modelcontextprotocol/hono`) speaking **Streamable HTTP** (`POST /mcp`).
* **Runtime Schema & Validation:** **Zod** (`zod` v4) for strict tool input/output schemas, environment configuration parsing, and inferred TypeScript types (`z.infer<typeof schema>`).
* **Search & File Traversal Performance:** Fast directory walking with explicit skip lists (`node_modules`, `.git`, `dist`, `build`, binary/secret files) and ripgrep (`rg`) or bounded regex/streaming search where available, with byte/line truncation limits so large repos never stall the server or blow up model context.
* **Testing & Quality:** **Vitest** (or `node:test`) for unit and sandbox-escape tests, plus **ESLint** / strict `tsc --noEmit` in CI.
* **Future Upgrade Path (Deferred):** **VS Code Extension API** (`vscode`) reusing the exact same workspace engine package/module without duplicating core filesystem or command logic.

---

## How It Needs to Be Built

### 1. Workspace Sandboxing & Path Resolution
* Accept a target workspace root (`--root` / `WORKSPACE_ROOT`) at startup.
* Canonicalize every file path using `path.resolve` and `fs.realpath` (including for non-existent target files by resolving the nearest existing ancestor).
* Reject any path that resolves outside the workspace root so symlinks or `..` segments cannot escape the project folder.
* Ignore heavy or sensitive directories by default in tree/search outputs (e.g., `node_modules`, `.git`, build artifacts, and `.env` secrets unless explicitly allowed).

### 2. Core MCP Toolset (Code Editor Capabilities)
Design focused, well-documented MCP tools with strict input schemas (e.g., Zod) and structured, concise outputs:
* **Inspection & Search:**
  * `list_files` / `get_tree`: List directory contents or project structure with depth/ignore controls.
  * `read_file`: Read file contents with optional line ranges (`startLine`, `endLine`) and line numbers to keep context usage efficient.
  * `search_files` / `grep`: Search filenames or text/regex patterns across the workspace.
* **Editing & Mutations:**
  * `write_file`: Create or overwrite a file within the workspace.
  * `edit_file` / `apply_patch`: Apply targeted line or search-and-replace edits cleanly and return exact line ranges modified.
  * `delete_file` / `create_directory`: Manage files and folders safely inside the workspace.
* **Execution & Verification:**
  * `run_command`: Run scoped shell commands (tests, builds, linters, git status) with `cwd` locked to the workspace root, configurable timeouts, and bounded `stdout`/`stderr` output.

### 3. Transport & Public Tunneling
* Implement MCP over a remote-friendly transport (such as **Streamable HTTP**) on a local loopback port (for example, localhost port 3000 at `/mcp`).
* Support tunneling tools like **ngrok** or **Cloudflare Tunnel** so web-based MCP clients can reach the local server over HTTPS.
* Keep logs strictly separated from protocol responses (never pollute MCP message streams with stray console output).

### 4. Authentication, Guardrails & Operational Controls
* **Authentication:** Require a strong bearer token or header secret on the HTTP/MCP endpoint so anyone who discovers the tunnel URL cannot read or modify your codebase.
* **Confirmation / Policy Controls:** Support read-only mode, command allowlists/denylists, or per-action guardrails for destructive operations (`run_command`, `delete_file`, large overwrites).
* **Observability:** Log tool invocations, timestamps, target paths, and command exit codes locally for auditing and debugging.

---

## Build Order

1. **Step 1 — Project Scaffold & Strict TypeScript Setup:** Initialize the TypeScript project with strict compiler flags, Zod config/schema validation, Vitest test runner, and a clean modular layout (`src/core/`, `src/tools/`, `src/transport/`).
2. **Step 2 — Workspace Sandbox & Path Guard:** Build canonical path resolution (`path.resolve` + `realpath` ancestor check), workspace boundary enforcement, ignore/denylist filtering, and unit tests covering `..`, symlinks, and out-of-root escapes.
3. **Step 3 — Core Inspection & Search Tools:** Implement `list_files`, `read_file` (with line ranges and byte caps), and `search_files` / `grep` with fast traversal and bounded output.
4. **Step 4 — Core Editing & Mutation Tools:** Implement `write_file`, `edit_file` (targeted replacement/line edits with exact modified line feedback), `create_directory`, and `delete_file`, returning structured results and recoverable tool errors (`isError: true`).
5. **Step 5 — Scoped Command Runner (`run_command`):** Add workspace-locked command execution with timeouts, bounded `stdout`/`stderr`, abort/cleanup handling, and basic safety guardrails.
6. **Step 6 — Streamable HTTP Server, Auth & Tunnel Verification:** Wire the workspace engine into an MCP Streamable HTTP endpoint (`127.0.0.1:3000/mcp`) with bearer token authentication, expose via ngrok or Cloudflare Tunnel, and test with MCP clients (Gemini, Claude, ChatGPT).
7. **Step 7 — Hardening & Audit Logging:** Add request/tool audit logging, read-only/policy flags, and refine tool descriptions based on real client tool-calling behavior. *(VS Code extension wrapper comes in a later phase on top of the core engine.)*
