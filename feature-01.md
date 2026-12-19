# Feature 01 - Tunnel Provider Management

**Project:** MCP-IO for VS Code  
**Roadmap item:** 1 - Manage ngrok and Cloudflare Tunnel from the sidebar  
**Target implementation branch:** `feature/tunnel-provider-management`  
**Starting branch:** `main`  
**Status:** Phase 4 sidebar/startup integration implemented; Phase 5 hardening and acceptance in progress
**Scope:** This document is the implementation source of truth for Feature 01. Keep it updated when implementation decisions change.

---

## 1. Goal

Allow users to select, configure, start, stop, restart, and monitor either **ngrok** or **Cloudflare Tunnel** from the MCP-IO Control Center, without manually running tunnel commands or editing provider configuration files.

The user should install the provider's official CLI, provide the required credentials and provider-specific configuration, and let MCP-IO perform the remaining setup and lifecycle management.

The existing manually managed/external public URL workflow must continue to work.

### Out of scope

- Turbo Mode (Roadmap item 2).
- Command Palette Quick Actions (Roadmap item 3).
- Bundling ngrok or cloudflared binaries inside the extension.
- Replacing or taking ownership of unrelated tunnels or DNS records.
- Installing or configuring system services that persist independently of the VS Code extension.
- Supporting arbitrary third-party tunnel providers in this feature.

## 2. Core design decisions

| Topic | Decision |
|---|---|
| Provider selection | User selects ngrok, Cloudflare Tunnel, or External / Manual |
| Binary distribution | Do not bundle provider binaries |
| CLI installation | User installs the official CLI; MCP-IO detects it and provides official download guidance |
| Automatic downloads | Not required for the initial implementation; can be evaluated later |
| Configuration | MCP-IO configures and operates the selected provider from the sidebar |
| Credentials | VS Code `SecretStorage` only |
| Non-secret settings | VS Code configuration / extension state |
| Process lifecycle | MCP-IO owns and tracks only the child processes it starts |
| ngrok hostname | Prefer the account's assigned stable Dev Domain; optionally support a reserved/custom domain |
| Cloudflare tunnel | Use a dedicated remotely-managed tunnel created for MCP-IO |
| Cloudflare DNS | Create/update only the selected hostname's DNS record, with ownership/conflict checks |
| Cleanup | Stop MCP-IO-managed processes; preserve provisioned tunnel and DNS resources for reuse |
| Existing manual setup | Keep the External / Manual mode and current public URL behavior |
| Platform support | Windows, macOS, Linux; CLI must run on the extension host (including remote extension hosts) |

### Why binaries are not bundled

ngrok and cloudflared are native executables with platform- and architecture-specific distributions. Shipping both would increase package size, multiply packaging/release combinations, and make MCP-IO responsible for binary updates and security fixes.

The extension should instead:

1. Detect the selected provider's executable.
2. Validate that it can be launched and identify its version.
3. Detect common installation locations and support a user-configured executable path if needed.
4. Show the provider's official installation instructions when the CLI is missing.
5. Offer a **Check again** action after installation.

Do not download executables from unofficial mirrors. A future optional installer must use official provider release sources, validate platform/architecture, verify official checksums/signatures where available, install into extension-managed storage, and be separately reviewed.

## 3. Provider setup strategy

### 3.1 ngrok

Use the ngrok Agent CLI and local Agent API.

**Authentication**

- Accept an ngrok Authtoken in the sidebar.
- Store it in VS Code `SecretStorage`.
- Supply it to the child process using the documented `NGROK_AUTHTOKEN` environment variable.
- Never pass the token as a CLI argument or print the child environment.
- Validate authentication through a controlled start/agent check, and return actionable errors without exposing the token.

**Hostname**

- Default to the stable Dev Domain assigned to the user's ngrok account.
- Support a user-provided reserved/custom ngrok domain as an advanced option.
- Do not treat a random temporary URL as a stable OAuth origin.
- Discover the actual active public HTTPS URL from the local ngrok Agent API after starting the process.

**Process / status**

- Start ngrok with an explicit local forwarding target, normally `http://127.0.0.1:<MCP_PORT>`.
- Use an argument array with `spawn()`; never use a shell.
- Inspect the loopback-only Agent API (normally `127.0.0.1:4040`) to discover the active endpoint and verify the agent.
- Never expose the Agent API to remote interfaces or public forwarding.
- Monitor both child-process exit and agent endpoint availability.
- Handle a busy Agent API port with clear guidance and a configurable alternative if supported by the CLI.
- Stop only the exact child process started by MCP-IO.

**Official references**

- Downloads: https://ngrok.com/download
- Agent CLI: https://ngrok.com/docs/gateway/agent/cli
- Agent API: https://ngrok.com/docs/gateway/agent/api
- Agent configuration: https://ngrok.com/docs/gateway/agent/config/v3
- Authtokens: https://ngrok.com/docs/gateway/agent/authtokens

The current implementation uses `ngrok http <loopback-origin>` and the modern local `GET /api/endpoints` resource. The older `GET /api/tunnels` Agent API is deprecated. Use `--url` for a reserved/custom HTTPS endpoint; the legacy domain/scheme flags are deprecated.

### 3.2 Cloudflare Tunnel

Use a **remotely-managed named tunnel** dedicated to MCP-IO. The extension should provision and configure it through Cloudflare's API rather than requiring users to manually create a tunnel and write ingress YAML.

**Prerequisites**

- A Cloudflare account.
- A domain/zone managed by the selected Cloudflare account.
- Account ID and Zone ID.
- A Cloudflare API token with the minimum permissions needed to manage the dedicated tunnel and the selected DNS record.
- The official `cloudflared` executable installed on the extension host.

The API operations used by the provider require:

| Resource | Permission | Why |
|---|---|---|
| Account - Cloudflare Tunnel | **Write** | Create/read the dedicated tunnel, update its remotely-managed ingress configuration, and retrieve its connector token. |
| Zone - DNS | **Read** | Validate the zone/account relationship and inspect existing DNS records before making changes. |
| Zone - DNS | **Write** | Create a new MCP-IO CNAME or update the exact saved record carrying the MCP-IO ownership marker. |

Scope the token to the selected account and selected zone. Cloudflare's current API documents these permission names as `Cloudflare Tunnel Write`, `DNS Read`, and `DNS Write`; a broad Zone Read permission is not required for the implemented validation call.

**Provisioning sequence**

1. Validate the account ID, zone ID, hostname, API token, and zone relationship.
2. Check whether MCP-IO already has a saved tunnel ID for this configuration.
3. If no tunnel exists, create a dedicated remotely-managed tunnel through Cloudflare's Create Tunnel API (using the remotely-managed configuration mode).
4. Persist the returned non-secret tunnel ID and account metadata.
5. Configure the tunnel's ingress rule so the selected hostname forwards to the MCP-IO local origin.
6. Ensure the ingress configuration has a terminal catch-all rule that does not expose unrelated local services.
7. Inspect the selected DNS hostname before changing it. If an existing record is unrelated or does not point to the MCP-IO tunnel, report a conflict instead of silently overwriting it.
8. Create or update only the hostname record owned by this MCP-IO configuration, pointing it to the tunnel's `<tunnel-id>.cfargotunnel.com` target as documented by Cloudflare.
9. Retrieve the connector token using the tunnel-token API and store it in SecretStorage (or retrieve it securely at startup when appropriate).
10. Start `cloudflared` using the supported `TUNNEL_TOKEN` environment variable; do not put the token in command-line arguments.
11. Configure a loopback-only metrics endpoint and use the active HA connection metric, alongside process health, to determine whether the connector is connected.

**Resource persistence and deletion**

- Stopping MCP-IO must stop the local connector process but preserve the Cloudflare tunnel, ingress configuration, and DNS record so they can be reused.
- Removing a provider configuration must not automatically delete DNS or the Cloudflare tunnel.
- A future explicit **Delete Cloudflare resources** action may be added, but it must show exactly which tunnel and DNS record will be deleted and require confirmation.
- Never delete an existing tunnel or DNS record unless MCP-IO can prove it owns that exact resource.

**Official references**

- cloudflared downloads: https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/downloads/
- Create Tunnel API: https://developers.cloudflare.com/api/tunnels/methods/create/
- Get Tunnel API: https://developers.cloudflare.com/api/tunnels/methods/get/
- Tunnel configuration API: https://developers.cloudflare.com/api/tunnels/config/methods/get/
- Update Tunnel configuration API: https://developers.cloudflare.com/api/tunnels/config/methods/update/
- Tunnel token API: https://developers.cloudflare.com/api/tunnels/token/methods/get/
- List DNS Records API: https://developers.cloudflare.com/api/dns/records/methods/list/
- Create DNS Record API: https://developers.cloudflare.com/api/dns/records/methods/create/
- Update DNS Record API: https://developers.cloudflare.com/api/dns/records/methods/edit/
- Tunnel run parameters (including `TUNNEL_TOKEN` and loopback metrics): https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/configure-tunnels/run-parameters/
- Tunnel metrics: https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/monitor-tunnels/metrics/
- Tunnel concepts and setup: https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/

> Before implementation, confirm the current API paths, required token permissions, request/response schemas, and CLI flags against the live official documentation. Provider APIs and CLI behavior can change.

## 4. Public URL and MCP-IO startup integration

### Existing constraint

The current `createHttpApp()` path requires a valid HTTPS `PUBLIC_URL` while constructing OAuth issuer and protected-resource URLs. The public origin is therefore part of server construction, not merely a display value.

The current extension startup flow reads settings, creates the HTTP app, starts the local listener, and then performs a local health check. Tunnel management must be integrated before the HTTP app is constructed whenever the provider determines the public URL dynamically.

### Required orchestration

Use a two-stage provider lifecycle so ngrok's dynamically assigned URL can be discovered before the OAuth application is created.

**Stage A - Prepare provider**

- Validate the selected CLI, provider configuration and credentials.
- For ngrok: start the ngrok agent/tunnel process and discover its actual stable HTTPS endpoint through the local Agent API.
- For Cloudflare: validate or provision the named tunnel, ingress and DNS configuration; the configured hostname is known before the connector starts.
- For External / Manual: use the existing configured public URL.
- Return a validated HTTPS origin and a managed resource/session handle.

**Stage B - Start local server and establish tunnel**

- Create MCP-IO's HTTP app using the returned public origin.
- Start the loopback-only MCP-IO listener.
- For Cloudflare: start the cloudflared connector after the local origin is listening.
- For ngrok: the agent may already be running; verify the origin can reach the now-running local server.
- Verify provider-specific connectivity and perform a public HTTPS reachability check.
- Mark the connection as **Connected** only after the relevant checks pass.

**Rollback**

If any stage fails, stop only resources started by that attempt in reverse order, close the HTTP app/listener if created, clear transient state, and leave previously provisioned provider resources intact.

### Public URL rules

- The origin used by MCP-IO must be HTTPS and must not contain credentials, a path, query or fragment.
- The MCP resource endpoint remains `<public-origin>/mcp`.
- Feed the selected provider's actual/configured hostname into the existing MCP-IO configuration before `createHttpApp()`.
- Do not change the OAuth issuer while the server is running. A public-origin change requires a coordinated server restart and may require the MCP client to reconnect.
- Do not report a configured hostname as connected merely because it is saved.

### Port changes

When the MCP-IO local port changes:

- Update the provider's forwarding origin/ingress configuration safely.
- Restart or reconcile the provider process when required by that provider.
- Re-verify public reachability before reporting Connected.
- If reconciliation fails, show the old/new target and actionable recovery information; do not silently claim the new port is active.

## 5. Sidebar UX

Add a **Tunnel Provider** section to the existing **Connections** tab. Do not create a new top-level tab.

### Provider choices

- **ngrok**
- **Cloudflare Tunnel**
- **External / Manual**

### ngrok form

- CLI detection/version and installation state.
- Official download link and **Check again** action when missing.
- Save/Replace and Remove actions. The sidebar opens a VS Code password input for the Authtoken so the secret never travels in a webview message.
- Domain selection: account-assigned stable Dev Domain by default; optional reserved/custom domain.
- Local forwarding target shown read-only and derived from the MCP-IO server port.
- Test configuration, Start tunnel, Stop tunnel and Restart tunnel controls.

### Cloudflare form

- cloudflared detection/version and installation state.
- Official download link and **Check again** action when missing.
- Account ID and Zone ID fields; the scoped API token is entered through a VS Code password input opened from the sidebar.
- Hostname input/validation.
- Tunnel name/ID displayed as managed metadata.
- Local forwarding target shown read-only and derived from the MCP-IO server port.
- Test credentials / Check permissions, Provision or Repair configuration, Start tunnel, Stop tunnel and Restart tunnel controls.
- Clear DNS conflict and missing-domain guidance.

### External / Manual form

- Preserve the existing public HTTPS origin and local tunnel target workflow.
- Explain that MCP-IO does not own or monitor the external tunnel process in this mode.
- Continue to allow server startup with a valid manually configured public origin.

### Status display

Display these real provider states:

- **Not configured**
- **CLI missing**
- **Needs authentication**
- **Configured**
- **Starting**
- **Connected**
- **Stopping**
- **Stopped**
- **Failed**

Also display:

- Selected provider.
- Active public origin and MCP endpoint.
- Actual local forwarding target.
- Process/connection status.
- Last actionable error (sanitized).
- Last successful connection/health-check time where useful.

Use separate server and tunnel status indicators. A running MCP-IO server does not imply a connected tunnel, and a configured tunnel does not imply that its process is running.

### Phase 4 implementation progress

- [x] Prepare the selected provider before `createHttpApp()` so OAuth issuer/resource metadata use the actual public origin.
- [x] Start the loopback MCP-IO listener before starting the Cloudflare connector.
- [x] Verify provider health and retry public HTTPS reachability before reporting Connected.
- [x] Re-check provider process/connection health periodically and update the tunnel state when connectivity drops or recovers.
- [x] Roll back the managed tunnel, HTTP app and listener after startup failure; preserve Cloudflare resources.
- [x] Add provider selection and External / Manual, ngrok and Cloudflare forms to the existing Connections tab.
- [x] Add CLI detection, official installation links, Check CLI and Check setup actions.
- [x] Add Start / Stop / Restart tunnel controls while keeping server and tunnel status separate.
- [x] Store provider settings and Cloudflare metadata in extension state; store all credentials in SecretStorage.
- [x] Collect credentials through a VS Code password input opened from the sidebar, not through webview messages.
- [x] Apply public-origin or port changes through a coordinated MCP-IO restart so OAuth metadata cannot drift from the active tunnel.
- [ ] Complete real-account smoke tests, extension-host reload checks and final README/troubleshooting documentation.

**Phase 4 progress:** Backend orchestration and sidebar controls are implemented and compile. Automated checks currently pass (164 tests, 0 failures); real ngrok/Cloudflare accounts and interactive VS Code host testing are still required before acceptance.

## 6. Credential and process security

### Secret storage

Use VS Code `SecretStorage` for:

- ngrok Authtoken.
- Cloudflare API token.
- Cloudflare connector/tunnel token.

Use ordinary settings or extension storage only for non-secret metadata:

- Provider selection.
- CLI executable path override (if provided).
- Cloudflare account ID and zone ID.
- Hostname, tunnel name and tunnel ID.
- Provider-specific non-secret options.
- MCP-IO local port (existing setting).

Secret entry must use VS Code's host password input opened by a sidebar action. Do not include secret values in `postMessage` payloads; webview messages may request that a credential prompt be opened, but carry only the provider identifier.

Secrets must never be written to:

- VS Code settings JSON.
- Workspace files.
- `ROADMAP.md` or generated documentation.
- Output logs or diagnostics.
- Webview state or ordinary webview messages.
- Error messages or crash reports.

The UI must not repopulate secret inputs after a successful save. Show a simple **Credential saved** indicator and explicit Save / Replace and Remove actions. The password prompt closes after saving.

### Child-process rules

- Use Node.js `spawn()` with an executable and argument array.
- Set `shell: false`.
- Never concatenate user-controlled values into a shell command.
- Pass supported provider credentials through child-process environment variables.
- Build a deliberate child environment; do not dump or log it.
- Redact tokens and sensitive values from provider stdout/stderr before logging or rendering errors.
- Capture bounded output and retain only a useful recent diagnostic tail.
- Track each process handle/PID owned by MCP-IO.
- Handle `error`, `exit`, unexpected termination, startup timeout, shutdown timeout and repeated stop requests.
- Attempt graceful termination, then use a bounded forced-termination fallback where supported.
- Do not kill unrelated processes by executable name or PID guessing.
- Ensure deactivation and startup rollback leave no MCP-IO-managed tunnel child process running unintentionally.

### Loopback-only local APIs

- ngrok Agent API and cloudflared metrics must bind to loopback.
- Do not forward the Agent API or metrics endpoint through the public tunnel.
- Do not expose diagnostic ports in sidebar links or public endpoint configuration.

### Remote extension hosts

The tunnel executable must run on the same extension host that runs MCP-IO. This includes SSH remote, WSL and Dev Container scenarios. Detect the extension-host OS and architecture, not the desktop UI's OS, and explain where the CLI must be installed.

## 7. Proposed source organization

Keep provider code out of the existing large extension activation module.

Suggested structure:

```text
vscode-extension/src/
├── tunnel/
│   ├── types.ts
│   ├── manager.ts
│   ├── process-manager.ts
│   ├── cli-detector.ts
│   ├── credentials.ts
│   ├── url-validation.ts
│   └── providers/
│       ├── ngrok.ts
│       └── cloudflare.ts
├── sidebar-provider.ts
├── extension.ts
└── ...
```

### Responsibilities

- `types.ts`: provider identifiers, lifecycle states, configuration/result types, sanitized errors and common interfaces.
- `manager.ts`: provider selection, prepare/start/stop/restart orchestration, public-origin handoff and state aggregation.
- `process-manager.ts`: safe child-process launch, output capture/redaction, timeout, termination and cleanup.
- `cli-detector.ts`: platform-aware executable discovery, optional custom path, version checks and actionable install guidance.
- `credentials.ts`: typed SecretStorage access, replacement and removal.
- `url-validation.ts`: strict HTTPS-origin and hostname validation.
- `providers/ngrok.ts`: ngrok authentication, launch, Agent API endpoint discovery and monitoring.
- `providers/cloudflare.ts`: Cloudflare API operations, dedicated tunnel provisioning, ingress/DNS reconciliation, connector launch and metrics monitoring.

Use a common provider contract, but do not force the providers into identical internal flows. ngrok's URL discovery and Cloudflare's API provisioning are materially different.

A candidate provider contract should cover:

- Detect / validate CLI.
- Validate credentials and provider configuration.
- Prepare configuration and determine the public origin.
- Start connector process.
- Check connection health.
- Stop connector process.
- Reconcile local-origin/port changes.
- Return sanitized diagnostic information.

The manager should own rollback and overall state transitions.

## 8. Implementation phases

### Phase 1 - Architecture and lifecycle foundation

- [x] Create `feature/tunnel-provider-management` from `main`.
- [x] Add provider types and lifecycle state model.
- [x] Add safe process manager with bounded output, cross-chunk secret redaction, termination and tests.
- [x] Add CLI detection/version support with custom executable paths, PATH lookup and common installation locations.
- [x] Add SecretStorage adapter and credential abstraction with tests.
- [x] Add provider manager abstraction, health verification and provider-process rollback tests.
- [x] Preserve the existing External / Manual mode in the provider manager without taking ownership of external processes.
- [x] Add test seams so provider lifecycle behavior can be tested without real accounts or external services.

**Phase 1 foundation validation:** `npm run check` passes (133 tests, 0 failures); `npm --prefix vscode-extension run compile` passes. The foundation is implemented as isolated modules. It is not yet wired into the extension activation/startup lifecycle or sidebar; that integration remains part of the later orchestration/UI work in this feature.

### Phase 2 - ngrok implementation

- [x] Add the ngrok provider implementation behind the shared provider contract.
- [x] Add secure Authtoken injection through `NGROK_AUTHTOKEN` (credential persistence uses the Phase 1 SecretStorage abstraction).
- [x] Support the account-assigned stable Dev Domain by default and an optional reserved/custom HTTPS URL.
- [x] Launch the CLI with an argument array, `shell: false`, a dedicated non-secret config file and a loopback-only Agent API.
- [x] Discover the active HTTPS endpoint through the modern loopback `/api/endpoints` API.
- [x] Verify local listener reachability and provider endpoint state; stop only the managed child process.
- [x] Wire the discovered public origin into MCP-IO startup before `createHttpApp()`.
- [x] Add provider-level port reconciliation by restarting the managed endpoint and preserving the stable origin.
- [x] Add mocked Agent API/process tests for provider preparation, authentication environment, endpoint selection and loopback enforcement.
- [ ] Add the documented manual smoke test with a real ngrok account and verify a real stable Dev Domain.

**Phase 2 progress:** Provider implementation, sidebar credential entry, startup orchestration and user-facing CLI installation guidance are integrated. The remaining Phase 2 acceptance item is a real-account smoke test with an ngrok stable Dev Domain.

### Phase 3 - Cloudflare provisioning and connector

- [x] Implement the provider against the official Cloudflare Tunnel API.
- [x] Validate Account ID, Zone ID, zone/account relationship, hostname and zone ownership.
- [x] Create a dedicated remotely-managed tunnel, or reuse only the saved tunnel ID after verifying its account, name and `config_src`.
- [x] Persist the tunnel ID before attempting subsequent provisioning steps so partial setup can be resumed.
- [x] Read existing ingress configuration and refuse to replace unrelated hostname routes.
- [x] Configure the selected hostname to the loopback MCP-IO origin with a terminal `http_status:404` catch-all.
- [x] Inspect all DNS record types for the exact hostname before creating or updating a CNAME.
- [x] Create the CNAME with the tunnel target and `proxied: true`; update only a saved record ID with the exact MCP-IO ownership marker.
- [x] Retrieve the raw connector token from the documented token API and save it through the SecretStorage callback.
- [x] Start `cloudflared` with `TUNNEL_TOKEN` in a deliberately filtered child environment, never in arguments.
- [x] Bind the Prometheus metrics endpoint to loopback and require `cloudflared_tunnel_ha_connections > 0` for Connected state.
- [x] Reconcile local-origin changes by updating the remotely-managed ingress configuration.
- [x] Add mocked API/process tests for provisioning, token handling, DNS ownership/conflicts, ingress conflicts, metrics health and rollback.
- [x] Add shared cloudflared CLI detection/version support and the official installation-guide URL.
- [x] Wire missing-CLI guidance and Check again action into the sidebar.
- [ ] Add a documented real-account smoke test using a dedicated test zone and scoped token.

**Phase 3 progress:** The provider implementation and 13 mocked tests are in place. Provisioning persists the tunnel ID before later API operations so retry can reuse the saved tunnel; it intentionally preserves Cloudflare resources on failure/Stop rather than deleting remote resources automatically. Shared CLI detection and the official download URL are available. Sidebar credential entry and missing-CLI guidance are integrated. Real-account smoke testing remains for acceptance.

**Exit condition:** A user with a Cloudflare-managed domain and appropriately scoped API token can provision and operate a dedicated MCP-IO tunnel from the sidebar without manually writing tunnel configuration or DNS records.

### Phase 4 - Sidebar integration and server orchestration

- [x] Add provider selector and dynamic provider-specific forms to Connections.
- [x] Add CLI detection, missing-CLI guidance and Check again.
- [x] Add secure credential entry and save/replace/remove UX using the VS Code password input.
- [x] Add Check setup and provider lifecycle controls.
- [x] Add separate server and tunnel status.
- [x] Integrate provider prepare/start/stop/restart with MCP-IO's HTTP startup/shutdown.
- [x] Implement public URL handoff and coordinated restart when the origin changes.
- [x] Apply local port changes through a coordinated server/tunnel restart.
- [x] Ensure provider state refreshes in the Overview and Connections pages.

**Exit condition:** Users can configure and operate both providers entirely from the sidebar, while the External / Manual workflow remains functional.

### Phase 5 - Hardening, documentation and acceptance

- [ ] Test startup rollback at every extension startup failure boundary.
- [x] Test repeated provider prepare/start/stop cycles and unexpected child-process exit.
- [ ] Test extension deactivation/reload in a live VS Code host and verify no orphaned MCP-IO-managed processes.
- [ ] Test coordinated local-port and public-origin changes in a live extension host.
- [x] Test process-output and provider-error secret redaction; verify webview messages carry no credential values.
- [x] Test Windows, macOS and Linux CLI discovery; document remote-host installation.
- [x] Run the complete repository checks and existing test suite.
- [x] Update the VS Code extension README with prerequisites, setup, permissions, troubleshooting and External / Manual behavior.
- [x] Update this feature document with actual implementation decisions and validation results.
- [ ] Only mark Roadmap item 1 complete after all acceptance criteria pass.

**Phase 5 progress:** Automated coverage now includes provider preparation rollback, repeated lifecycle cycles, unexpected child-process exit, ngrok endpoint-discovery timeout, provider and public-HTTPS health recovery, DNS conflict safety and simulated Windows/macOS/Linux CLI discovery. Live provider accounts and VS Code extension-host reload testing remain outstanding.

## 9. Test strategy

### Unit tests

- Provider state transitions and valid/invalid transitions.
- CLI discovery on Windows, macOS and Linux, including custom executable paths.
- Version parsing and unsupported-version errors.
- Process spawn arguments and environment injection.
- SecretStorage save/read/replace/delete behavior.
- Redaction of tokens in stdout, stderr and thrown errors.
- ngrok Agent API response parsing and endpoint selection.
- Cloudflare API request construction, response parsing and pagination where applicable.
- Hostname and HTTPS-origin validation.
- DNS conflict detection and ownership checks.
- Tunnel configuration reconciliation for local port changes.
- Startup rollback and cleanup ordering.

### Integration / manual smoke tests

- ngrok with a real account and stable Dev Domain.
- ngrok with a reserved/custom domain.
- Cloudflare with a test zone and scoped API token.
- Cloudflare DNS record conflict and recovery behavior.
- Public HTTPS reachability and OAuth metadata using the provider URL.
- Stop/restart and extension reload while a tunnel is active.
- External / Manual mode regression test.

Automated tests must mock external APIs and child processes; they must not require real provider credentials or mutate real DNS resources.

## 10. Acceptance criteria

Feature 01 is complete only when all of the following are true:

- [ ] The user can select ngrok, Cloudflare Tunnel, or External / Manual in Connections.
- [ ] Missing CLI detection provides a correct official download link and Check again action.
- [ ] CLI validation identifies executable/version problems with actionable errors.
- [ ] ngrok can be authenticated and operated from the sidebar without terminal commands.
- [ ] ngrok's active stable HTTPS origin is discovered from the Agent API and passed to MCP-IO.
- [ ] Cloudflare can be authenticated using a scoped API token stored in SecretStorage.
- [ ] Cloudflare provisioning creates/reuses a dedicated tunnel and configures ingress/DNS safely.
- [ ] Cloudflare connector token is never exposed in ordinary settings, UI state or logs.
- [ ] Cloudflare connector is operated from the sidebar without manual commands or YAML edits.
- [ ] Configured, starting, connected, stopped and failed states are distinguished accurately.
- [ ] Connection state is based on provider-specific health checks, not just the existence of a child process.
- [ ] Public MCP endpoint and OAuth issuer match the selected active/configured provider origin.
- [ ] Port changes reconcile the tunnel forwarding target safely.
- [ ] Stopping MCP-IO or deactivating the extension does not leave MCP-IO-managed tunnel processes running.
- [ ] Existing provider resources are preserved on Stop and unrelated provider resources are never deleted.
- [ ] Credential values do not appear in settings JSON, webview state, logs, diagnostics or error messages.
- [ ] Existing External / Manual public URL configuration continues to work.
- [ ] Existing tests pass; new tests cover provider behavior and lifecycle failures.
- [ ] README explains prerequisites, account setup, provider permissions, remote extension hosts and troubleshooting.

## 11. Operational rules for the implementation

1. Work only on `feature/tunnel-provider-management`; do not implement Roadmap items 2 or 3 in this branch.
2. Read this file before each implementation phase and update its checkboxes as work is validated.
3. Do not modify or remove existing MCP-IO server, OAuth, approval, workspace or command behavior unless required for tunnel integration and covered by regression tests.
4. Do not store provider credentials in repository files, `.env`, workspace settings or ordinary VS Code configuration.
5. Never claim a tunnel is Connected based only on a process being alive.
6. Never overwrite an unrelated Cloudflare tunnel configuration or DNS record.
7. Do not silently delete provider-side resources when stopping the extension.
8. Keep provider APIs behind interfaces so the project can test all failure paths without network access.
9. Run targeted tests after each phase and the complete `npm run check` before completion.
10. Do not mark roadmap checkboxes complete until the acceptance criteria are demonstrably satisfied.

## 12. Documentation links

Use official documentation as the source of truth and verify API paths, CLI flags, permission requirements and response schemas again immediately before implementing each provider.

### ngrok

- Downloads: https://ngrok.com/download
- Agent CLI: https://ngrok.com/docs/agent/cli
- Agent API: https://ngrok.com/docs/agent/api
- Authtoken configuration: https://ngrok.com/docs/agent/cli#authtoken

### Cloudflare

- cloudflared downloads: https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/downloads/
- Cloudflare Tunnel overview: https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/
- Create Tunnel API: https://developers.cloudflare.com/api/tunnels/methods/create/
- Get Tunnel API: https://developers.cloudflare.com/api/tunnels/methods/get/
- Tunnel configuration API: https://developers.cloudflare.com/api/tunnels/config/methods/get/
- Update Tunnel configuration API: https://developers.cloudflare.com/api/tunnels/config/methods/update/
- Tunnel token API: https://developers.cloudflare.com/api/tunnels/token/methods/get/
- List DNS Records API: https://developers.cloudflare.com/api/dns/records/methods/list/
- Create DNS Record API: https://developers.cloudflare.com/api/dns/records/methods/create/
- Update DNS Record API: https://developers.cloudflare.com/api/dns/records/methods/edit/
- Tunnel run parameters (including `TUNNEL_TOKEN` and loopback metrics): https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/configure-tunnels/run-parameters/
- Tunnel metrics: https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/monitor-tunnels/metrics/

### VS Code

- VS Code API reference: https://code.visualstudio.com/api/references/vscode-api
- Extension capabilities / remote development: https://code.visualstudio.com/api/advanced-topics/remote-extensions
- SecretStorage API: https://code.visualstudio.com/api/references/vscode-api#SecretStorage

---

**Implementation order:** Architecture and lifecycle foundation → ngrok → Cloudflare → sidebar/server integration → hardening and acceptance.
