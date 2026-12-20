# MCP-IO for Visual Studio Code

MCP-IO runs the MCP server from your VS Code workspace and provides a sidebar for server, approval, workspace and remote-access controls.

The Connections view supports three remote-access modes:

- **Manual** - use an HTTPS origin and tunnel that you manage yourself (for example, a Cloudflare Tunnel configured in the Cloudflare dashboard or a reverse proxy).
- **ngrok** - uses the official `@ngrok/ngrok` SDK directly from the extension host (no `ngrok` CLI binary required).
- **Cloudflare** - uses a Cloudflare Quick Tunnel via `cloudflared` (no Cloudflare account or API token required; creates a temporary `trycloudflare.com` URL on each start).

Tunnel configuration, credentials and lifecycle actions are available through the VS Code UI.

## Requirements

- Visual Studio Code 1.150.0 or later.
- Node.js 20.19 or later for building the extension from source.
- A public HTTPS origin for remote MCP clients. Managed providers can supply this origin automatically.
- For **ngrok**: an ngrok Authtoken (no CLI binary required).
- For **Cloudflare** Quick Tunnel: `cloudflared` installed on the **VS Code extension host**.

In Remote SSH, WSL or a Dev Container, the extension host may run on a different operating system from the desktop UI. Install `cloudflared` on the host running this extension, not merely on the computer displaying VS Code. The optional executable-path field refers to a path on that extension host.

## Build and run from source

From the repository root:

```bash
npm install
npm run build:vscode
```

Open the repository in VS Code and press **F5** to launch the Extension Development Host.

The extension's output is available from **View → Output → MCP-IO**. Provider startup, health checks, shutdown and actionable errors are logged there. Provider credentials are redacted from managed-process output.

## Connections

Open the MCP-IO sidebar and select **Connections**.

### Manual

1. Select **Manual**.
2. Enter the public HTTPS origin, without a path, in **Public HTTPS URL**.
3. Set the local port used by MCP-IO.
4. Save the connection.
5. Start your external reverse proxy or tunnel separately, forwarding to the displayed loopback target.

MCP-IO validates the HTTPS origin but does not start, stop or monitor an externally managed process. This preserves the existing manual workflow.

### ngrok

1. Select **ngrok** on the Connection page.
2. Select **Configure** under **ngrok Authtoken**. VS Code opens a password input; the Authtoken is stored directly in VS Code SecretStorage.
3. Optionally enter a reserved HTTPS domain. Leave it blank to use the domain assigned to your ngrok account.
4. Save connection settings and select **Start MCP server**.

MCP-IO opens the tunnel listener using the `@ngrok/ngrok` SDK without spawning an external `ngrok` binary or polling a local Agent API.

### Cloudflare

1. Install `cloudflared` on the VS Code extension host: [Cloudflare Tunnel downloads](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/downloads/).
2. Select **Cloudflare** and choose **Check setup**. If `cloudflared` is not found, use **Install guide**, install it on the extension host, then check again.
3. Optionally provide an absolute `cloudflared` executable path under **Advanced**.
4. Save connection settings and select **Start MCP server**.

MCP-IO runs `cloudflared tunnel --no-autoupdate --url http://127.0.0.1:<port>` and reads the generated `https://*.trycloudflare.com` URL before starting the local server so OAuth metadata matches the live URL. For a fixed domain via a Cloudflare dashboard-managed tunnel, use **Manual**.

## Starting, stopping and restarting

- **Start server + tunnel** starts MCP-IO and the selected managed provider in the required order.
- **Start tunnel** starts or repairs the managed tunnel when the local MCP-IO server is already running.
- **Stop tunnel** stops only the managed tunnel; the local MCP-IO server remains running.
- **Restart tunnel** restarts the provider. If its public origin changes, MCP-IO also restarts the server so OAuth issuer and protected-resource metadata remain consistent.
- **Stop server + tunnel** stops the managed tunnel before closing the local server.
- Manual mode does not expose managed tunnel-process controls.

The Connections view reports server and tunnel status separately, along with the active public endpoint, local forwarding target, CLI status, last connection time and actionable errors. A running local server does not imply that a tunnel is connected.

Changing the provider, public origin or local port requires a coordinated restart. Reconnect the MCP client if the public origin changes.

## Settings

| Setting | Description |
|---|---|
| `mcp-io.port` | Local HTTP listener port and managed tunnel forwarding target. |
| `mcp-io.publicUrl` | Public HTTPS origin used by Manual mode. Managed providers supply their own origin. |
| `mcp-io.readOnly` | Keeps workspace mutation tools disabled. |
| `mcp-io.enableExec` | Controls the approved command/process tools. |
| `mcp-io.allowedOrigins` | Exact browser origins allowed by the local HTTP boundary. |

Non-secret tunnel settings are stored in VS Code extension state. ngrok Authtokens are stored in VS Code SecretStorage. Secrets are not included in webview state or webview messages.

## Troubleshooting

- **Cloudflare CLI not found:** install `cloudflared` on the extension host, not only on the desktop UI machine. Use the executable-path override under **Advanced** if needed, then select **Check setup**.
- **ngrok authentication fails:** replace the Authtoken via **Configure** and retry. The token is validated when the SDK listener opens.
- **Tunnel configured but not connected:** check the MCP-IO Output channel for startup, health check and public HTTPS reachability errors.
- **OAuth client stops connecting after a domain change:** restart MCP-IO and reconnect the MCP client so it uses the current public issuer.

## Commands

- `MCP-IO: Quick Actions` - open the native Command Palette action picker for status, endpoint/config copying, Control Center navigation, Turbo Mode and server lifecycle.
- `MCP-IO: Start Server`
- `MCP-IO: Stop Server`
- `MCP-IO: Restart Server`
- `MCP-IO: Show Output`

The Quick Actions picker reports local server and tunnel state separately. It copies the public endpoint only while the public connection is active, otherwise it uses the local endpoint when available. Gemini CLI configuration uses its Streamable HTTP `httpUrl` field; merge the copied `mcpServers` entry into `~/.gemini/settings.json` rather than replacing the file. MCP-IO currently does not support access tokens in URL query parameters, so the tokenized-endpoint entry explains the limitation instead of copying a nonfunctional URL. Turbo Mode uses the same confirmation and session policy as the Control Center. Tunnel-specific setup and controls remain in the Connections sidebar.

## Installing release builds

Release builds are packaged for specific extension-host platforms because the ngrok SDK uses an optional native dependency. Download the VSIX matching the operating system and architecture of the VS Code extension host (not necessarily the desktop UI host when using Remote SSH, WSL or a Dev Container). The current automated release targets Windows x64, Linux x64 with glibc, and the architecture of the macOS runner (x64 or ARM64).

## Security notes

- Provider credentials are entered through VS Code's host password input, launched from the sidebar. Secret values are never sent in ordinary webview messages.
- Credentials are stored in SecretStorage, not workspace files, repository files, `.env` files or ordinary VS Code settings.
- Managed processes are launched with argument arrays and `shell: false`.
- Provider tokens are passed through child-process environment variables, never command-line arguments.
- Process output is bounded and credential-redacted.
- MCP-IO stops only processes it started. It does not kill unrelated ngrok or cloudflared processes.
- Cloudflare Quick Tunnel creates no named tunnel or DNS resources; stopping/deactivating MCP-IO stops only its owned `cloudflared` process.
