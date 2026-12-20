# MCP-IO Feature Roadmap

This file tracks the outstanding Control Center and VS Code integration work requested on December 17, 2026. Items below are planned features; none of the items in this checklist should be considered implemented until they are checked off and validated.

## 1. Manage ngrok and Cloudflare Tunnel from the sidebar

**Goal:** Let users configure and control either supported tunnel provider from the MCP-IO Control Center, without needing to run tunnel commands manually.

- [ ] Add a tunnel-provider selector in the **Connections** section for **ngrok** and **Cloudflare Tunnel**.
- [ ] Detect whether the selected provider's CLI is installed and show clear setup guidance when it is missing.
- [ ] Add provider-specific configuration fields, including the credentials and tunnel/hostname details required by each provider.
- [ ] Store authentication tokens and other secrets with VS Code `SecretStorage`; do not store them in ordinary settings, expose them in the UI after saving, or include them in logs.
- [ ] Allow users to configure the public hostname/domain and the local MCP-IO forwarding target.
- [ ] Start, stop, and restart the selected tunnel from the sidebar, managing the child process lifecycle safely.
- [ ] Show the real tunnel state (starting, connected, stopped, or failed), the active public URL, the local forwarding target, and actionable error output.
- [ ] Feed the verified active public origin into MCP-IO's connection details so the displayed MCP endpoint and OAuth configuration match the running tunnel.
- [ ] Handle server-port changes and server shutdown without leaving orphaned tunnel processes.
- [ ] Document provider prerequisites, account setup, and any steps that still have to be completed in the provider dashboard.

**Acceptance criteria**

- A user can configure and operate ngrok (with Authtoken) or Cloudflare Tunnel from the sidebar without manually entering tunnel commands in a terminal.
- MCP-IO distinguishes a saved/configured tunnel from a tunnel that is actually running and connected.
- Tunnel credentials never appear in settings JSON, output logs, diagnostics, or ordinary UI text.
- Stopping MCP-IO or the tunnel leaves no MCP-IO-managed tunnel process running unintentionally.

## 2. Add Turbo Mode

**Status: COMPLETE — 2026-12-20.** Implemented and validated on `feature/turbo-mode`; see `feature-02.md` for implementation notes and test results. The Command Palette Quick Actions entry remains part of Feature 03.

**Goal:** Provide an explicit opt-in mode in which the AI can perform supported operations without asking the user to approve each individual operation.

- [x] Add a clearly visible **Turbo Mode** toggle to the Control Center.
- [x] Keep Turbo Mode **off by default** and require an explicit user action to enable it.
- [x] Define and document exactly which approval-gated operations Turbo Mode covers (explicit action allowlist).
- [x] Update the approval flow so eligible operations are automatically approved while Turbo Mode is active, without showing an individual approval prompt.
- [x] Keep all existing capability and security policies in force. Turbo Mode does not override read-only mode, disabled execution, OAuth scopes, workspace boundaries, protected-path checks, denied-command rules, or command timeouts.
- [x] Make the active state unmistakable in the sidebar and show a clear enable warning. The Quick Actions picker state is part of Feature 03.
- [x] Record Turbo Mode activation/deactivation and automatically approved operations in the audit/output logs without recording secrets or sensitive operation contents.
- [x] Ensure disabling Turbo Mode immediately restores the normal approval flow for subsequent requests.
- [x] Decide and document session-only behavior; Turbo Mode never silently enables after a fresh installation or new session.
- [x] Add tests for both modes, including verifying that existing server-side restrictions still reject disallowed operations when Turbo Mode is enabled.

**Acceptance criteria**

- [x] With Turbo Mode off, the existing per-operation approval behavior remains unchanged.
- [x] With Turbo Mode on, eligible operations proceed without individual VS Code approval prompts.
- [x] Turbo Mode removes approval prompts only; it does not grant capabilities that the active server policy, OAuth scopes, or workspace restrictions do not permit.
- [x] The user can immediately see whether Turbo Mode is active and can turn it off from the sidebar. Quick Actions picker integration is tracked in Feature 03.

## 3. Implement the VS Code Command Palette quick actions

**Reference:** `Screenshot 2026-12-17 201852.png` in the workspace. The screenshot uses the former LocalBridge branding; use **MCP-IO** for all new command titles and UI text.

- [ ] Add an **MCP-IO: Quick Actions** command that opens a VS Code Quick Pick containing the relevant actions and current connection status.
- [ ] Show a dynamic status/header item indicating whether MCP-IO is running locally or through a public tunnel, including the active MCP endpoint when available.
- [ ] Add **Copy MCP Endpoint** for the standard `/mcp` endpoint.
- [ ] Add **Copy MCP Endpoint (with token)** for compatible URL-only clients that require the access token in the URL. Treat the resulting URL as a secret: reveal/copy it only on explicit request and never log or persist it in plaintext.
- [ ] Add **Copy MCP Config (Gemini CLI)** to copy the `mcpServers` configuration snippet intended for the user's Gemini CLI settings file (`~/.gemini/settings.json`).
- [ ] Add **Open MCP-IO** to reveal/focus the MCP-IO Control Center sidebar.
- [ ] Add **Turbo Mode: On/Off** as a state-aware quick action that toggles the same setting as the sidebar control.
- [ ] Add **Open MCP-IO Settings** to open the extension's configuration in VS Code Settings.
- [ ] Add **Restart MCP-IO** and **Stop MCP-IO** actions, with availability and labels reflecting the current server state.
- [ ] Keep the existing **Start Server**, **Stop Server**, **Show Server Status**, and **Show Output** commands working; avoid duplicate or conflicting command registrations.
- [ ] Add automated tests for command registration, status-aware Quick Pick items, endpoint/config copying, Turbo Mode toggling, and server lifecycle actions.

**Acceptance criteria**

- Users can access the screenshot's core actions from the VS Code Command Palette through one MCP-IO quick-actions picker.
- Status and available actions update to match whether the server and tunnel are running.
- Copy actions use the current configured endpoint and client configuration rather than stale or hard-coded values.
- All command labels and descriptions use MCP-IO branding.

## Suggested implementation order

1. **Tunnel management:** establish provider process lifecycle and reliable public-URL state before building actions that depend on the active tunnel.
2. **Turbo Mode:** implement the explicit opt-in approval behavior and preserve server-side security restrictions.
3. **Command Palette quick actions:** connect the picker to the finished tunnel, endpoint, server lifecycle, and Turbo Mode controls.
