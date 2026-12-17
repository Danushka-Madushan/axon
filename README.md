# MCP-IO

MCP-IO is a local-first [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) server for giving a compatible AI client controlled access to a development workspace on your computer. The server and file operations run on your machine; an HTTPS tunnel can make the MCP endpoint reachable by a remote client.

> **Preview software:** MCP-IO is under active development. Review the security notes and test it with a non-sensitive workspace before using it on important projects.

## What it provides

- Workspace-scoped file inspection, search, Git information and editor/language-service context when running in VS Code.
- Optional file changes and workspace operations, with a separate local approval for each protected action.
- Optional command execution and managed development processes, disabled by default and gated by server policy, OAuth scope and local approval.
- OAuth 2.0 authorization with PKCE for remote MCP clients.
- A VS Code Control Center for starting and stopping the server, viewing connection details, handling approvals and editing settings.

## Requirements

- Node.js 20 or newer and npm.
- Git, for the Git tools.
- A project directory you are comfortable exposing to an AI client.
- A stable HTTPS origin and a tunnel or reverse proxy that forwards to the local MCP-IO listener when connecting from a remote client.

The standalone server binds to `127.0.0.1`; it does not expose a public network listener. MCP-IO does not install, start or configure your tunnel provider.

## Run from source

The npm package and VS Code extension are not currently published. To run the current source version:

```powershell
git clone https://github.com/Danushka-Madushan/mcp-io.git
Set-Location mcp-io
npm install
Copy-Item .env.example .env
```

Edit `.env` and set `PUBLIC_URL` to the stable HTTPS **origin** assigned to your tunnel (for example, `https://mcp.example.com`). Do not include `/mcp`, another path, query parameters or a fragment in this setting.

Build and start the server, choosing the local project directory that the client may access:

```powershell
npm run build
node dist/main.js --root "D:\Projects\my-project" --port 3000 --public-url "https://mcp.example.com"
```

Configure your tunnel to forward `https://mcp.example.com` to `http://127.0.0.1:3000`, preserving paths. The MCP endpoint to enter in your remote client is:

```text
https://mcp.example.com/mcp
```

Complete the OAuth authorization flow in the client. Keep the server process and tunnel running while you use the connection. Do not share the endpoint as a substitute for OAuth; access is protected by bearer tokens.

## Configuration

Copy `.env.example` to `.env` and adjust the settings before starting the server. The CLI also supports overrides; run `node dist/main.js --help` for the current option list.

| Variable | Default | Description |
|---|---:|---|
| `WORKSPACE_ROOT` | Current directory | Workspace directory available to MCP tools. |
| `PORT` | `3000` | Local HTTP port. The listener remains loopback-only. |
| `PUBLIC_URL` | Required | Stable public HTTPS origin used for OAuth and resource binding. |
| `READ_ONLY` | `false` | Disables mutation and execution capabilities when enabled. |
| `ENABLE_EXEC` | `false` | Enables command and managed-process tools on the server. |
| `ALLOW_MUTATIONS_WITH_READ_SCOPE` | `false` | Exposes mutation tools to clients that request only `workspace:read`; every mutation still requires local approval. |
| `ALLOWED_ORIGINS` | Empty | Optional comma-separated browser origins accepted by the HTTP layer. |
| `ALLOWED_COMMANDS` | `node,npm,python,python3,git,pytest` | Executable names permitted when execution is enabled. |
| `DENIED_COMMANDS` | Shells and command wrappers | Additional executable names denied by policy. |
| `COMMAND_TIMEOUT_MS` | `30000` | Default command timeout, from 1,000 to 120,000 milliseconds. |

### Access scopes and approvals

The MCP client must receive `workspace:read` to use workspace tools. Mutation tools normally require `workspace:write`. Some clients request only read scope; setting `ALLOW_MUTATIONS_WITH_READ_SCOPE=true` makes mutation tools available to those clients, but **does not remove local approval**. `READ_ONLY=true` always disables mutations. Command and managed-process tools additionally require `ENABLE_EXEC=true` on the server and `workspace:exec` from the client.

File changes, command execution, managed-process operations, requests to managed local development servers and other sensitive operations require a local owner decision. When running as a standalone process, use the local approval prompt or open `http://127.0.0.1:3000/__local/approvals` on the same computer when no interactive terminal is available (replace `3000` if you configured a different port). The approval page is loopback-only; it is not available through the public tunnel. VS Code-hosted approvals are shown in the extension's Control Center.

### Security notes

- Start with a disposable or non-sensitive workspace and keep `ENABLE_EXEC=false` unless you need it.
- The workspace boundary limits file tools, but it is **not an operating-system sandbox**.
- An approved command runs with the permissions of the operating-system account running MCP-IO. It may access that account's files, credentials, processes and network resources. The executable allowlist is not a security boundary.
- Do not expose the local approval endpoint through a tunnel or reverse proxy.
- Use a stable HTTPS origin and protect access to the AI client account and its OAuth tokens.
- Do not commit `.env`, OAuth state, audit data or other credentials to source control.

## VS Code extension

The optional extension runs the same MCP server inside the VS Code extension host and adds editor and language-service tools. Its sidebar Control Center provides server status, connection details, approvals and settings. See the [VS Code extension guide](./vscode-extension/README.md) for setup and use.

## Local state

MCP-IO stores OAuth records, undo history, project context and audit data outside the selected workspace, under `~/.mcp-io/` (on Windows, under your user home directory). Existing state from the earlier `.localbridge/` directory is migrated when it is safe to do so. If both old and new state directories contain data, MCP-IO stops rather than merging or overwriting either one; back up and reconcile them manually before restarting.

Workspace tools protect MCP-IO's state directory, `.git`, common credential locations and secret-like files from ordinary access.

## Contributing

Development setup, code layout, test commands and the local protocol-conformance harness are documented in [CONTRIBUTING.md](./CONTRIBUTING.md).

## License

This repository does not currently declare an open-source license. No license to use, modify or redistribute the code is granted by this README; check with the project owner before relying on it.