<div align="center">
  <img src="./icon.svg" alt="MCP-IO logo" width="144" />
  <h1>MCP-IO</h1>
</div>

<p align="center">
  <strong>A local-first Model Context Protocol server and VS Code control center for AI-assisted development.</strong>
</p>

<p align="center">
  <a href="https://github.com/Danushka-Madushan/mcp-io/actions/workflows/ci.yml"><img src="https://github.com/Danushka-Madushan/mcp-io/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="https://github.com/Danushka-Madushan/mcp-io/actions/workflows/release-vsix.yml"><img src="https://github.com/Danushka-Madushan/mcp-io/actions/workflows/release-vsix.yml/badge.svg" alt="VS Code extension release" /></a>
  <img src="https://img.shields.io/badge/Node.js-20%2B-339933?logo=nodedotjs&logoColor=white" alt="Node.js 20 or newer" />
  <img src="https://img.shields.io/badge/License-Personal%20%26%20Non--Commercial-blue" alt="Personal and non-commercial use license" />
</p>

MCP-IO gives compatible AI clients controlled access to a selected development workspace through the [Model Context Protocol](https://modelcontextprotocol.io/). It runs as a standalone local server or inside Visual Studio Code, where the extension adds a Control Center, editor context, approval handling and managed tunnel options.

> **Development status:** MCP-IO is actively developed and is not yet presented as a stable production product. Review the security guidance, use a disposable or non-sensitive workspace for initial evaluation, and keep optional execution capabilities disabled unless required.

## Contents

- [Highlights](#highlights)
- [How it works](#how-it-works)
- [Requirements](#requirements)
- [Quick start](#quick-start)
- [VS Code extension](#vs-code-extension)
- [Remote connectivity](#remote-connectivity)
- [Security model](#security-model)
- [Configuration](#configuration)
- [Local data](#local-data)
- [Development](#development)
- [GitHub Actions and releases](#github-actions-and-releases)
- [Troubleshooting](#troubleshooting)
- [Project status](#project-status)
- [Contributing](#contributing)
- [License](#license)

## Highlights

- **Workspace-aware MCP tools** - inspect files, search a project, access Git information and use available editor/language-service context.
- **Controlled changes** - supported file mutations and sensitive operations are gated by local approval and server-side policy.
- **Optional command and process tools** - explicitly enabled and subject to execution policy, client scopes and local approval.
- **OAuth 2.0 with PKCE** - remote MCP clients authenticate using the server's OAuth flow and bearer access tokens.
- **VS Code Control Center** - manage the server, connections, approvals and settings from the editor.
- **Managed remote tunnels** - the extension supports ngrok and Cloudflare Quick Tunnel, alongside Manual mode for externally managed HTTPS endpoints.
- **Command Palette Quick Actions** - access connection status, endpoint/config copying, Control Center navigation, Turbo Mode and server lifecycle actions.
- **Session-only Turbo Mode** - an explicit opt-in mode for the supported approval allowlist; it does not grant additional capabilities or bypass server policy.

## How it works

MCP-IO runs the MCP server on the computer hosting the selected workspace. The server listens on loopback (127.0.0.1) rather than exposing a public listener directly.

For remote clients, an HTTPS tunnel or reverse proxy forwards requests to that local listener. The public origin is used for OAuth/resource metadata, while actual MCP access remains protected by OAuth bearer tokens.

The VS Code extension hosts the same server lifecycle and adds editor integrations and a graphical Control Center. You can use the standalone server without the extension, or use the extension as the primary way to manage MCP-IO from VS Code.

## Requirements

| Requirement | Details |
|---|---|
| Node.js | 20 or newer for the standalone server; use Node.js 20.19+ when building the VS Code extension from source. |
| npm | Installed with Node.js. |
| Git | Required for Git-related tools. |
| Visual Studio Code | 1.125.0 or newer for the extension. |
| HTTPS endpoint | Required for remote MCP clients. Local-only clients can use the loopback endpoint. |

For Cloudflare Quick Tunnel, cloudflared must be installed on the machine hosting the VS Code extension. ngrok uses the official @ngrok/ngrok SDK and does not require the ngrok CLI.

## Quick start

The repository currently provides source-based setup; the npm package is not published as a stable distribution.

### 1. Clone and install

```bash
git clone https://github.com/Danushka-Madushan/mcp-io.git
cd mcp-io
npm ci
```

### 2. Configure the environment

Copy .env.example to .env.

PowerShell:

```powershell
Copy-Item .env.example .env
```

macOS / Linux:

```bash
cp .env.example .env
```

Set WORKSPACE_ROOT to the project directory MCP-IO should expose. For remote access, set PUBLIC_URL to the stable HTTPS origin assigned to your tunnel, for example https://mcp.example.com. Do not include /mcp, a query string or a fragment.

### 3. Build and start

```bash
npm run build
node dist/main.js --root "/path/to/your/project" --port 3000 --public-url "https://mcp.example.com"
```

For local-only use, omit --public-url and connect to:

```text
http://127.0.0.1:3000/mcp
```

For remote access, configure your tunnel or reverse proxy to forward the public HTTPS origin to http://127.0.0.1:3000, preserving the request path. The remote MCP endpoint is:

```text
https://mcp.example.com/mcp
```

Complete the OAuth authorization flow in your MCP client. Keep both the server and tunnel running while the client is connected. Sharing the endpoint URL does not grant access; authentication uses bearer tokens.

To see supported CLI options, run node dist/main.js --help.

## VS Code extension

The VS Code extension runs MCP-IO within the extension host and provides the primary graphical management experience.

### Build and launch from source

```bash
npm ci
npm ci --prefix vscode-extension
npm run build:vscode
```

Open the repository in VS Code and press **F5** to launch an Extension Development Host. See the [extension guide](./vscode-extension/README.md) for detailed provider setup, controls and troubleshooting.

The MCP-IO Activity Bar view provides server status, local/public connection details, connection modes, tunnel lifecycle controls, approval handling and server configuration.

### Command Palette

Open the VS Code Command Palette and run **MCP-IO: Quick Actions** to inspect server/tunnel status, copy the current MCP endpoint, copy a Gemini CLI configuration snippet, open the Control Center or extension settings, toggle Turbo Mode, and start/restart/stop MCP-IO.

The tokenized endpoint option currently reports that URL query-token authentication is unsupported. MCP-IO does not generate a tokenized URL or weaken its OAuth authentication model.

## Remote connectivity

The extension provides three connection modes:

| Mode | Description |
|---|---|
| **Manual** | Use an HTTPS origin and tunnel/reverse proxy that you operate separately. MCP-IO validates the configured origin but does not manage the external process. |
| **ngrok** | Starts a tunnel using the official @ngrok/ngrok SDK. An ngrok Authtoken is stored in VS Code SecretStorage. |
| **Cloudflare Quick Tunnel** | Starts cloudflared and obtains a temporary trycloudflare.com HTTPS origin. A Cloudflare account or API token is not required for this Quick Tunnel mode. |

MCP-IO distinguishes a configured provider from a tunnel that is actually connected. A running local server does not by itself mean remote access is available.

For a fixed Cloudflare hostname or a dashboard-managed named tunnel, configure that tunnel externally and use Manual mode. MCP-IO's Cloudflare integration manages Quick Tunnels; it does not create named tunnels, DNS records or Cloudflare account resources.

See the [Connections guide](./vscode-extension/README.md#connections) for provider-specific setup and lifecycle details.

## Security model

MCP-IO is designed around explicit local control, but it is important to understand what that does-and does not-protect.

### Authentication and authorization

- Remote MCP access is protected by OAuth 2.0 authorization with PKCE and bearer access tokens.
- Workspace tools require the relevant client scope, normally workspace:read.
- Mutation tools normally require workspace:write.
- Command and managed-process tools additionally require ENABLE_EXEC=true and the client's workspace:exec scope.
- Local approval remains required for protected operations. Turbo Mode removes prompts only for its explicit supported allowlist during the active session; it does not grant new scopes or capabilities.

### Execution risk

**Command execution is not a sandbox.** An approved command runs with the operating-system permissions of the account running MCP-IO. It may access that account's files, credentials, processes and network resources.

The workspace boundary and executable allowlist are useful policy controls, but neither should be treated as an operating-system security boundary.

### Recommended precautions

1. Start with a disposable or non-sensitive workspace.
2. Keep ENABLE_EXEC=false unless command/process tools are genuinely needed.
3. Keep READ_ONLY=true when write operations are not required.
4. Do not expose the local approval endpoint through a tunnel or reverse proxy.
5. Use HTTPS for remote connections and protect your MCP client account and OAuth credentials.
6. Do not commit .env, access tokens, tunnel credentials, OAuth state or audit data.
7. Review each approval request carefully, especially commands and process operations.

When running the standalone server, the local approval page is available on the same computer at http://127.0.0.1:3000/__local/approvals (adjust the port if changed). This page is loopback-only and must not be exposed publicly. In VS Code, approvals are handled through the Control Center.

## Configuration

Copy .env.example to .env and adjust the values as needed. The CLI also accepts supported overrides; use node dist/main.js --help for the current command-line options.

| Variable | Default | Description |
|---|---|---|
| WORKSPACE_ROOT | Current directory | Workspace directory available to MCP tools. |
| PORT | 3000 | Local HTTP port. The server binds to loopback only. |
| PUBLIC_URL | Unset | Stable public HTTPS origin used for OAuth/resource binding when remote access is configured. |
| READ_ONLY | false | Disables mutation and execution capabilities when enabled. |
| ENABLE_EXEC | false | Enables command and managed-process tools on the server. |
| ALLOW_MUTATIONS_WITH_READ_SCOPE | false | Allows mutation tools to be exposed to clients with only workspace:read; local approval is still required. |
| ALLOWED_ORIGINS | Empty | Optional comma-separated browser origins accepted by the HTTP layer. |
| ALLOWED_COMMANDS | node,npm,python,python3,git,pytest | Executable names permitted when execution is enabled. |
| DENIED_COMMANDS | Shells and command wrappers | Additional executable names denied by policy. |
| COMMAND_TIMEOUT_MS | 30000 | Default command timeout, from 1,000 to 120,000 milliseconds. |

### Scope and policy interactions

- The client needs workspace:read to use workspace tools.
- Mutation tools normally require workspace:write. ALLOW_MUTATIONS_WITH_READ_SCOPE=true changes tool exposure for read-scope clients, but does not remove local approval.
- READ_ONLY=true always disables mutations.
- Command and managed-process tools require both server-side ENABLE_EXEC=true and client-side workspace:exec.
- Existing command allow/deny rules, workspace restrictions, protected paths, validation and timeouts remain in force.

## Local data

MCP-IO stores OAuth records, undo history, project context and audit data outside the selected workspace, under ~/.mcp-io/ (on Windows, under your user home directory).

When safe, existing state from the earlier .localbridge/ directory is migrated. If both old and new state directories contain data, MCP-IO stops rather than merging or overwriting either directory. Back up and reconcile the data manually before restarting.

Workspace tools protect MCP-IO's state directory, .git, common credential locations and secret-like files from ordinary access.

## Development

### Prerequisites

- Node.js 20 or newer and npm.
- Git.
- VS Code 1.125.0 or newer for extension development.

### Install dependencies

```bash
npm ci
npm ci --prefix vscode-extension
```

### Validation and build commands

Run from the repository root:

| Command | Purpose |
|---|---|
| npm run check | Typecheck, lint and run the automated test suite. |
| npm run typecheck | TypeScript validation. |
| npm run lint | Lint server, tests and extension sources. |
| npm test | Run automated tests. |
| npm run build | Build the standalone server into dist/. |
| npm run build:vscode | Build the server and compile/bundle the VS Code extension. |
| npm run conformance:server | Start the local protocol-conformance test harness. |

The conformance harness is intended only for local protocol testing. It uses a temporary workspace, bypasses OAuth and binds to loopback. **Never expose it through a tunnel or reverse proxy.** Additional instructions are in [CONTRIBUTING.md](./CONTRIBUTING.md).

### Repository structure

```text
mcp-io/
├── .github/workflows/     # CI and VSIX release automation
├── src/                   # Server, authentication, policy and MCP tools
├── tests/                 # Server and core tests
├── vscode-extension/
│   ├── src/               # VS Code extension and Control Center
│   ├── tests/             # Extension tests
│   └── media/             # Extension UI assets
├── icon.svg               # Project logo
├── README.md
└── CONTRIBUTING.md
```

## GitHub Actions and releases

The CI workflow runs on pushes and pull requests, installs dependencies from lockfiles, and validates the server and VS Code extension build.

The **Release VSIX** workflow can be started manually from the Actions tab or automatically by pushing a version tag matching the package version, currently `v1.1.0`. It builds separate platform-targeted VSIX packages for Windows x64, Linux x64 (glibc), and the architecture of the macOS runner (x64 or ARM64). Each package installs the matching optional ngrok native dependency and verifies that it is present before uploading the artifact. For tag pushes, all platform VSIX files are attached to a GitHub Release with generated release notes.

Marketplace publishing is not configured. A release asset does not imply that the extension is available in the Visual Studio Marketplace.

## Troubleshooting

| Problem | What to check |
|---|---|
| Remote client cannot connect | Confirm the server is running, the tunnel is connected, the public origin matches PUBLIC_URL, and the client uses the current /mcp endpoint. |
| OAuth fails after changing domains | Restart MCP-IO and reconnect the client using the new public origin. |
| Tunnel is configured but unavailable | Check the MCP-IO Output channel and the provider's setup/connection status. |
| Cloudflare executable not found | Install cloudflared on the extension host. In Remote SSH, WSL or a Dev Container, this may be a different machine from the desktop. |
| ngrok authentication fails | Re-enter the Authtoken through the extension's Configure action and retry. |
| Mutation tools are not available | Check READ_ONLY, client OAuth scopes and ALLOW_MUTATIONS_WITH_READ_SCOPE. |
| Command tools are not available | Check ENABLE_EXEC, the client's workspace:exec scope and the executable allow/deny policy. |
| Approval page is unreachable | For standalone mode, open it locally at 127.0.0.1; it is intentionally not exposed through the public tunnel. |

For extension-specific diagnostics, open **View → Output → MCP-IO** in VS Code.

## Project status

- MCP-IO is under active development; interfaces and behavior may change.
- The standalone npm package is not currently published as a stable distribution.
- The VS Code extension release workflow produces VSIX artifacts and GitHub Release assets; Marketplace publication is not configured.
- URL query-token authentication is not supported. Use the OAuth bearer-token flow.
- Cloudflare integration manages Quick Tunnels, not named tunnels, DNS or account resources.
- The repository uses the custom Personal and Non-Commercial Use License in [`LICENSE`](./LICENSE). It is not an OSI-approved open-source license; commercial use and redistribution require separate written permission.

## Contributing

Bug reports, focused improvements and security-minded reviews are welcome. Please read [CONTRIBUTING.md](./CONTRIBUTING.md) before making changes.

For security-sensitive issues, avoid publishing credentials, tokens, private workspace data or exploitable details in a public issue.

## License

MCP-IO is provided under the [Personal and Non-Commercial Use License](./LICENSE). It permits private personal, educational and non-commercial evaluation use, subject to the license terms. Commercial use and redistribution require prior written permission. This is a custom restrictive license, not an OSI-approved open-source license.
