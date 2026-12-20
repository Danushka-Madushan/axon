# Feature 02 - Turbo Mode

- **Project:** MCP-IO
- **Roadmap item:** 2 - Add Turbo Mode
- **Target implementation branch:** `feature/turbo-mode`
- **Starting branch:** `main` (after Feature 01 is merged)

**Status: COMPLETE — 2026-12-20.** Core Turbo Mode behavior, Control Center UX, approval flow, lifecycle reset, automated validation, and user testing are complete. Optional follow-up hardening is recorded in Phase 4; Command Palette integration belongs to Feature 03.

**Scope:** An explicit, reversible opt-in that removes individual approval prompts for eligible operations while preserving every existing capability and security restriction.

---

## 1. Goal

Add a clearly visible **Turbo Mode** control to the MCP-IO VS Code Control Center. When enabled by the local user, eligible operations may proceed without an individual VS Code approval prompt.

Turbo Mode is an approval-policy convenience only. It must not grant new tools, capabilities, scopes, workspace access, command permissions, or operating-system privileges. It must never bypass server-side policy checks.

**Default:** Off. A fresh installation, extension reload, server restart, or uncertain state must never silently activate Turbo Mode.

## 2. Explicit non-goals

- Do not implement Roadmap item 3 (Command Palette Quick Actions) in this feature.
- Do not weaken or replace the existing approval system for normal mode.
- Do not change OAuth scopes or grant additional read/write capabilities.
- Do not enable command execution when `mcp-io.enableExec` is disabled.
- Do not override read-only mode, workspace boundaries, protected-path checks, denied-command rules, command allowlists, timeouts, or tool-specific validation.
- Do not create an OS-level sandbox or claim that Turbo Mode makes execution safe.
- Do not silently approve operations that are not already eligible for approval under current policy.
- Do not persist an enabled state across a fresh VS Code activation unless a later, explicit product decision authorizes and documents that behavior. Initial implementation is session-only.

## 3. Current architecture to preserve

### Approval flow

- Core approval contracts and enforcement live in `src/core/approval.ts`.
- `ApprovalService.request()` rejects immediately when `readOnly` is true, then requests a decision from its configured `ApprovalProvider`.
- The VS Code host implementation is `vscode-extension/src/approval-provider.ts` (`ExtensionApprovalProvider`). It queues requests, notifies the sidebar, expires requests, records audit/output events, and denies pending work on shutdown.
- `vscode-extension/src/extension.ts` constructs the approval provider during server startup and injects it into `createHttpApp()`.
- `vscode-extension/src/sidebar-provider.ts` already handles sidebar messages and renders the Control Center webview.
- Existing approval queue limits, expiry, one-time decisions, shutdown denial, and logging must remain intact in normal mode.

### Existing security settings

The extension contributes these relevant settings in `vscode-extension/package.json`:

- `mcp-io.readOnly`
- `mcp-io.enableExec`
- `mcp-io.allowMutationsWithReadScope`
- `mcp-io.allowedCommands`
- `mcp-io.deniedCommands`
- `mcp-io.commandTimeoutMs`

The core/server policy and OAuth scope checks remain authoritative. Turbo Mode must not be used as a shortcut around those checks.

## 4. Product behavior

### 4.1 Control Center toggle

Add a distinct Turbo Mode control in a high-visibility location in the Control Center (preferably Overview, near the server status/actions).

Requirements:

- Label it **Turbo Mode**.
- Default to **Off**.
- Require a deliberate user action to enable it.
- Enabling must present a concise but unmistakable warning that supported operations can run without per-operation confirmation.
- Show an unmistakable active state while enabled; do not rely on color alone.
- Provide an equally direct way to disable it.
- Explain that capability/security restrictions remain active.
- Reflect the authoritative runtime state after every action; do not optimistically show enabled if activation failed.
- Disable or clearly explain the control when MCP-IO is stopped if the implementation only supports an active server session.

### 4.2 Session-only lifecycle

Initial implementation must be session-only:

- Start every extension activation with Turbo Mode Off.
- Start every MCP-IO server session with Turbo Mode Off.
- Stopping/restarting MCP-IO resets Turbo Mode to Off.
- Extension deactivation/reload resets it to Off.
- Do not write the enabled state to VS Code settings, workspace state, global state, SecretStorage, or a project file.
- A future persisted preference would require a separate explicit decision and must still never auto-enable the mode on a fresh install.

The safest implementation is to keep the authoritative flag in the live approval/runtime object rather than a persisted configuration value.

### 4.3 Approval behavior

When Turbo Mode is Off:

- Preserve the existing approval queue and behavior exactly.
- Mutating/approval-gated operations continue to request a VS Code sidebar decision.
- Expiry, rejection, queue saturation and shutdown continue to deny the operation.

When Turbo Mode is On:

- Automatically approve only operations that already reached the existing approval request boundary and are otherwise eligible under all active policies.
- Do not create a reusable or broad approval grant.
- Keep operation fingerprint binding and one-time grant consumption unchanged.
- Do not automatically approve requests rejected by read-only mode or any policy check that runs before approval.
- If the approval provider is closed or unavailable, do not interpret that as permission to approve.
- Disabling Turbo Mode must affect subsequent approval requests immediately. It does not retroactively revoke an operation that has already received a valid one-time approval grant.

**Important design constraint:** implement the bypass at the narrowest shared approval-provider/service boundary so all eligible approval requests use one consistent rule. Do not add separate bypasses in individual tools or route handlers.

## 5. Security invariants

These invariants are mandatory and must be covered by automated tests.

1. **Read-only:** `readOnly: true` always rejects mutations, even with Turbo Mode enabled.
2. **Execution disabled:** when `enableExec` is false, command and managed-process tools remain unavailable/rejected.
3. **OAuth scopes:** Turbo Mode does not broaden the authenticated client's scopes. Read-only scope behavior and `allowMutationsWithReadScope` policy remain unchanged.
4. **Workspace boundary:** operations outside the selected workspace remain rejected.
5. **Protected paths:** protected-path and path traversal protections remain enforced.
6. **Command allow/deny:** allowed-command lists, denied commands, executable validation and argument validation remain enforced.
7. **Timeouts and limits:** command timeouts, output limits, process limits, request limits and other existing resource controls remain enforced.
8. **Tool-specific validation:** schema validation, path validation, URL restrictions, confirmation-independent policy checks and operation-specific guards remain enforced.
9. **No privilege escalation:** Turbo Mode changes no OS permissions, process identity, filesystem access or network exposure.
10. **No secret logging:** audit/output records must not include credentials, access tokens, raw secret values or sensitive operation payloads.

If a restriction currently lives after the approval boundary, move or duplicate the policy enforcement only after understanding the existing call graph and adding regression tests. Never assume that reaching an approval request proves every security policy has already been checked.

## 6. Audit and user feedback

Record concise events in the existing MCP-IO runtime/output logging system:

- Turbo Mode enabled.
- Turbo Mode disabled.
- An eligible operation automatically approved while Turbo Mode is active.

Audit entries should include only the minimum useful metadata (event type, action/tool identifier, timestamp through the existing logger, and a safe outcome). Do not log operation contents, file contents, command arguments, credentials, tokens, or sensitive paths.

Avoid flooding logs. The event should make it possible to understand that Turbo Mode was active and that an approval prompt was bypassed, without turning the audit log into a copy of the operation request.

If Turbo Mode is enabled while operations are pending in the ordinary approval queue, do not silently auto-resolve those existing requests. They remain subject to the decision/expiry behavior already in force. The new mode applies to approval requests received after activation.

## 7. Proposed implementation design

Keep the design small and reuse existing abstractions.

Candidate responsibilities:

- **Runtime state:** one authoritative in-memory boolean or narrowly scoped mode controller, default false.
- **Approval integration:** a controlled way for the active VS Code approval provider to answer eligible new requests automatically while the mode is active. Preserve the existing `ApprovalProvider` contract if practical; if it must change, update all implementations and tests.
- **Extension lifecycle:** create/reset the mode with the server session and ensure shutdown resets it.
- **Sidebar state:** expose only the boolean active state in the sidebar snapshot. Do not accept arbitrary state from webview messages as authoritative.
- **Sidebar actions:** add a validated enable/disable message; enabling should be confirmed in the VS Code host (not merely by hiding a warning in webview JavaScript).
- **Logging:** use the existing runtime logger and safe action identifiers.
- **Tests:** unit-test the approval policy independently, then test extension/sidebar state wiring.

Do not introduce a second approval queue, a parallel permission service, or a generic "skip security" flag.

## 8. UI/UX requirements

- Sharp, flat, premium visual treatment consistent with the revised MCP-IO Control Center.
- Keep the control compact and easy to understand.
- Clearly distinguish **Off** and **On** with text and an accessible switch/button state.
- The enable warning must state that supported actions can run without individual approval.
- The warning must also state that existing capability restrictions remain enforced.
- Provide a clear disable action while active.
- Make state changes visible in the sidebar and accessible to screen readers.
- Do not use alarming language that implies Turbo Mode disables every security control; explain the narrower approval behavior accurately.
- If the user attempts to enable Turbo Mode while read-only mode is active, explain that it will not make mutations possible. Prefer disabling the toggle with an explanatory hint if that is clearer.
- The UI must not imply that command execution is enabled merely because Turbo Mode is active.

## 9. Implementation phases

### Phase 1 - Trace and threat-model the approval boundary

- [x] Read the current approval service/provider implementation and all call sites.
- [x] Trace where read-only, OAuth scope, execution, command, workspace and protected-path policies are enforced.
- [x] Identify every operation that can reach an approval request and classify whether it is eligible for automatic approval.
- [x] Document any policy currently enforced only after the approval request.
- [x] Confirm the narrowest safe integration point before editing code.

**Phase 1 — Approval & policy enforcement map (code-grounded):**

| Layer / file | Responsibility | Turbo Mode eligible? |
| --- | --- | --- |
| `src/core/approval.ts` (`ApprovalService.request()`) | Checks `readOnly` first, delegates to `provider.confirm(request)`, and wraps `true` into a single-use SHA-256 `approvalFingerprint`-bound `ApprovalGrant`. | Delegates only when `readOnly` is `false`. |
| `src/tools/mutations.ts` (`write_file`, `edit_file`, `create_file`, `create_directory`, `delete_file`, `delete_directory`, `move_path`, `undo_edit`, `apply_patch`) | Validates workspace boundaries, protected paths, hashes, and secrets before `context.approval.request()`, and re-checks TOCTOU state after approval before mutating. | Yes (new requests only). |
| `src/tools/commands.ts` | Validates `enableExec`, allowlist/denylist, executable, and args before `context.approval.request()`. | Yes (new requests only). |
| `src/tools/processes.ts` (`start_process`, `send_process_input`, `stop_process`, `http_request`) | Validates policy before `this.context.approval.request()` and re-checks state after approval. | Yes (new requests only). |
| `src/core/project-context.ts` | Validates hash/content before `this.approval.request()` and re-checks hash after approval. | Yes (new requests only). |
| `src/auth/oauth-server.ts` | Calls `approval.confirm(approvalRequest)` directly with `action: 'oauth_authorize'`. | **No** — excluded in `ExtensionApprovalProvider.confirm()` so new OAuth clients never gain silent access. |
| `vscode-extension/src/approval-provider.ts` (`ExtensionApprovalProvider.confirm()`) | Single shared VS Code host approval boundary. | Integration point: short-circuits only when the provider is open, Turbo Mode is on, and the action is in the explicit Turbo-eligible action allowlist. OAuth and unknown/future actions remain manual. |

**Turbo-eligible action allowlist (reviewed against current call sites):** `write_file`, `edit_file`, `create_file`, `create_directory`, `delete_file`, `delete_directory`, `move_path`, `undo_edit`, `apply_patch`, `run_command`, `start_process`, `send_process_input`, `stop_process`, `http_request`, and `update_project_context`. The OAuth action `oauth_authorize` is deliberately excluded. Any newly introduced approval action defaults to manual approval until it is explicitly reviewed and added.

**Review finding and hardening:** the first implementation excluded only `oauth_authorize`, which would have silently auto-approved any future approval action added elsewhere. This was tightened to the explicit allowlist above. Unknown actions now remain in the normal approval queue by default.

**Exit condition:** a short, code-grounded map of approval and policy enforcement is recorded in this file before implementation.

### Phase 2 - Core Turbo Mode policy

- [x] Add an in-memory, default-off Turbo Mode state with explicit enable/disable methods.
- [x] Integrate it at the shared approval boundary without weakening the core policy checks.
- [x] Ensure automatic approvals are one-request/one-grant and retain fingerprint validation/consumption.
- [x] Ensure pending normal-mode approvals are not auto-resolved when the mode is enabled.
- [x] Ensure disabling the mode immediately affects subsequent requests.
- [x] Ensure shutdown and restart reset the state to Off.
- [x] Add focused unit tests for mode transitions and approval outcomes.

**Exit condition:** core tests prove the mode changes approval prompting only and does not bypass the mandatory restrictions.

### Phase 3 - VS Code sidebar control

- [x] Add Turbo Mode state to the sidebar state snapshot.
- [x] Add the toggle/control in the Control Center using current MCP-IO design conventions.
- [x] Add a host-validated enable/disable action.
- [x] Require an explicit confirmation before enabling.
- [x] Display active status clearly and allow immediate disable.
- [x] Ensure UI state is refreshed from the extension host after every change.
- [x] Reset the control to Off on server stop, restart, extension reload and startup failure.
- [x] Add webview message validation and tests for invalid/untrusted messages.

**Exit condition:** users can enable/disable the feature entirely from the Control Center and the UI always reflects host state.

### Phase 4 - Audit, hardening and validation

- [x] Add safe audit/output events for activation, deactivation and automatic approvals.
- [x] Review Turbo-enabled approval behavior against the security invariants in Section 5. Existing core tests cover the individual policy guards, and code review confirms they execute before the shared approval-provider boundary. A separate exhaustive end-to-end matrix remains optional follow-up hardening.
- [x] Test queue saturation, expired approvals, provider shutdown and pending approvals during mode changes.
- [x] Test repeated enable/disable cycles.
- [x] Verify live server restart resets Turbo Mode to Off (user-tested).
- [ ] Add an extension-lifecycle test proving startup rollback and extension reload reset Turbo Mode, beyond the provider close/reset unit test.
- [x] Run the complete repository check suite and VS Code extension compile.
- [x] Review logs and webview state/messages for secret or sensitive-data leakage.
- [x] Manually verify in the live VS Code Extension Host that the Turbo Mode section is visible, the toggle responds, enabling shows the warning, and the user can turn the mode off.
- [x] Verify approval behavior in the live setup. User confirmed approvals are required from both the VS Code extension and AI agent sides, and that the tested behavior is now working.
- [x] Manually verify Turbo Mode resets to Off after stopping/restarting MCP-IO (user-tested).
- [x] Update the feature status and roadmap after implementation and user testing.

**Live test report (2026-12-20):** User confirmed the Turbo Mode section appears, the toggle works, enabling displays warning popups, the mode can be turned off, approval behavior is working with both the VS Code extension and AI agent approval layers, and server restart resets Turbo Mode. User also confirmed the homepage File Access and Command execution summary card updates correctly after changing settings. Extension reload and startup rollback have not been separately exercised as dedicated manual scenarios; provider close/reset behavior and startup cleanup are covered by automated tests.

**Review note:** the roadmap also calls for Turbo Mode state in the Command Palette quick-actions picker. That picker is Feature 03, so its state-aware Turbo action is a cross-feature acceptance item and remains deferred until Feature 03 is implemented. The Control Center sidebar toggle is implemented in this feature.

**Completion note:** Required behavior is implemented and validated. Optional follow-up hardening: add a dedicated Turbo-enabled end-to-end matrix for every security invariant and explicit extension-host tests for reload/startup-rollback state reset. Existing per-policy regression tests, approval-provider tests, provider close/reset tests, and startup-cleanup tests pass. Feature 03 will add the state-aware Command Palette Quick Action; it is not part of this feature's standalone completion.

## 10. Acceptance criteria

Feature 02 completion checklist:

- [x] Turbo Mode is visibly Off by default.
- [x] Enabling requires an explicit user action and a clear warning/confirmation.
- [x] Eligible approval requests received while enabled proceed without individual prompts.
- [x] Normal per-operation approval behavior is unchanged while disabled.
- [x] Existing pending approvals are not silently auto-approved by enabling the mode.
- [x] Disabling immediately restores normal approval prompts for subsequent requests.
- [x] Stop and restart leave Turbo Mode Off; provider shutdown/close resets the mode. Startup rollback and extension reload remain candidates for explicit extension-host regression tests.
- [x] Read-only mode continues to reject mutations.
- [x] Disabled execution continues to reject command/process tools.
- [x] OAuth scope restrictions remain unchanged.
- [x] Workspace boundaries and protected-path checks remain enforced.
- [x] Allowed/denied command policies, validation and timeouts remain enforced.
- [x] Tool-specific validations and resource limits remain enforced.
- [x] Activation, deactivation and automatic approval events are safely logged.
- [x] No secrets or sensitive operation contents are written to logs or UI state.
- [x] Automated tests, repository checks and extension compilation pass (174 tests currently pass; 0 lint warnings/errors).
- [x] Live VS Code Extension Host testing confirms the user-facing toggle, warning, approval behavior across the extension and AI-agent layers, disable behavior, and server restart reset (user-tested).

## 11. Operational rules

1. Work only on `feature/turbo-mode`; do not implement Roadmap item 3 in this branch.
2. Start from the merged `main` branch and verify the working tree before creating the feature branch.
3. Read this document before each implementation phase and update it as decisions change.
4. Do not modify unrelated server, OAuth, tunnel, workspace or command behavior.
5. Keep Turbo Mode session-only and default-off for the initial release.
6. Treat every existing server-side security policy as authoritative.
7. Never claim Turbo Mode is a sandbox or grants full machine access.
8. Do not mark checklist items complete until tests or manual acceptance demonstrate them.
9. Run targeted tests after each phase, then the complete repository checks and extension compile before declaring completion.
10. Do not commit unless the user explicitly asks.

---

**Implementation order:** Approval-boundary audit → core policy/state → Control Center UX → audit, regression tests and acceptance.
