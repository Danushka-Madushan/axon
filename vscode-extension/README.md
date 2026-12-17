# MCP-IO for VS Code

MCP-IO for VS Code runs the MCP-IO server inside the VS Code extension host and adds editor and language-service tools. It includes a sidebar Control Center for managing the server without using a terminal.

> **Preview:** The extension is not currently published in the Visual Studio Marketplace. The instructions below run it from this repository in an Extension Development Host.

## What the Control Center does

Open the MCP-IO icon in the Activity Bar to access these sections:

- **Overview:** See the server state and selected workspace, and start or stop the server.
- **Connections:** Configure the public HTTPS URL and local port, then copy the MCP endpoint and tunnel target.
- **Approvals:** Review individual pending operations and approve or deny them. Dismissing the view does not approve a request.
- **Settings:** Control read-only mode, command execution and the advanced command policy.

## Run the extension from source

Requirements: Node.js 20 or newer, npm and VS Code `1.125.0` or newer.

Clone the repository and build both packages from the repository root:

```powershell
git clone https://github.com/Danushka-Madushan/mcp-io.git
Set-Location mcp-io
npm install
npm install --prefix vscode-extension
npm run check
npm run build:vscode
```

Open the `vscode-extension` folder in VS Code and press **F5**. This starts an Extension Development Host with MCP-IO loaded. Open a project folder in that new window, then select the MCP-IO icon in the Activity Bar.

## Connect a remote MCP client

1. Open your project folder in the Extension Development Host.
2. Open **Connections** and enter a stable public HTTPS origin, such as `https://mcp.example.com`. Enter the origin only, without `/mcp` or another path.
3. Set the local port in **Connections**, then review the access policy in **Settings**. Command execution is disabled by default.
4. Start the server from **Overview**.
5. Configure your HTTPS tunnel separately to forward the public origin to the local target shown in **Connections** (normally `http://127.0.0.1:3000`). Preserve request paths.
6. Add the public MCP endpoint shown in the sidebar to your MCP client and complete OAuth authorization.

MCP-IO does not install, start or configure Cloudflare Tunnel, ngrok or another tunnel provider. Keep the VS Code window, server and tunnel running while using the connection.

## Settings

The extension contributes these VS Code User settings:

| Setting | Default | Purpose |
|---|---:|---|
| `mcp-io.port` | `3000` | Local loopback HTTP port. Set in **Connections**. |
| `mcp-io.publicUrl` | Empty | Stable public HTTPS origin used for OAuth. Set in **Connections**. |
| `mcp-io.readOnly` | `false` | Disable mutation and execution capabilities. Set in **Settings**. |
| `mcp-io.enableExec` | `false` | Enable command and managed-process tools on the server. Set in **Settings**. |
| `mcp-io.allowMutationsWithReadScope` | `false` | Expose mutations to read-scope clients; local approval is still required. Set in **Settings**. |
| `mcp-io.allowedCommands` | `node`, `npm`, `python`, `python3`, `git`, `pytest` | Executable names permitted when execution is enabled. Set in **Settings**. |
| `mcp-io.deniedCommands` | Shells and command wrappers | Additional executable names denied by policy. Set in **Settings**. |
| `mcp-io.commandTimeoutMs` | `30000` | Default finite-command timeout, in milliseconds. Set in **Settings**. |

The Control Center saves these settings to VS Code User settings. Workspace-level overrides can take precedence, so remove conflicting overrides if the sidebar reports that a setting cannot be changed effectively. Changes to a running server require a restart.

## Commands

These commands are also available from the Command Palette:

- **MCP-IO: Start Server**
- **MCP-IO: Stop Server**
- **MCP-IO: Show Server Status**
- **MCP-IO: Show Output** — open the live extension/server log in VS Code's Output panel.

## Live output

Run **MCP-IO: Show Output** from the Command Palette, or select **MCP-IO** in the Output panel's channel picker. The log reports extension startup and shutdown, the selected workspace name and listener port, MCP authentication and client requests, tool invocations and outcomes, OAuth events, and local approval decisions. VS Code timestamps and levels each entry.

The log intentionally excludes access and refresh tokens, authorization codes, request bodies, command arguments and tool output. MCP-IO does not start or monitor the external HTTPS tunnel, so the channel shows the configured public endpoint and local forwarding target rather than claiming the tunnel is running.

## Workspace access and approvals

The server exposes only the workspace folder selected when it starts. When VS Code has multiple workspace folders, choose which one MCP-IO may expose. Editor information, language-service requests and diagnostics are restricted to that workspace. Paths outside it and secret-like files are excluded.

Protected changes and sensitive operations require an explicit local owner decision in the **Approvals** section. Each approval applies to one request. Pending requests expire after 60 seconds and are denied when the server stops or the extension deactivates.

The `read_terminal` tool reports output only from processes started and tracked by MCP-IO. It does not inspect arbitrary integrated terminal tabs or unrelated operating-system processes.

## Security warning

Command execution and managed processes are **not an operating-system sandbox**. When enabled and approved, commands run with the permissions of the VS Code user and may access that account's files, credentials, processes and network resources. The executable allowlist is not a security boundary. Keep `mcp-io.enableExec` disabled unless it is needed, and connect only trusted clients to a workspace you are comfortable exposing.

## Troubleshooting

- **The client cannot connect:** Confirm the server is running, the tunnel forwards to the local port shown in **Connections**, and the public endpoint ends in `/mcp`.
- **OAuth fails:** Confirm `mcp-io.publicUrl` exactly matches the tunnel's stable HTTPS origin. Do not include `/mcp` in the setting.
- **Changes do not appear:** Restart MCP-IO after changing settings.
- **A setting will not save:** Check for a workspace or workspace-folder override in VS Code Settings.

For source development and automated checks, see the repository's [contributor guide](../CONTRIBUTING.md).