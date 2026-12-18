# MCP-IO for Visual Studio Code

MCP-IO runs the MCP server from your VS Code workspace and provides a sidebar for server, approval, workspace and remote-access controls.

The Connections view supports three remote-access modes:

- **External / Manual** — use an HTTPS origin and tunnel that you manage yourself.
- **ngrok** — MCP-IO starts and monitors its own ngrok process and discovers the public endpoint from the local Agent API.
- **Cloudflare Tunnel** — MCP-IO provisions a dedicated remotely-managed tunnel, configures its ingress and DNS record, and starts `cloudflared`.

Tunnel configuration, credentials and lifecycle actions are available through the VS Code UI. Once the provider CLI is installed on the extension host, no terminal commands or YAML editing are required for normal setup; CLI installation itself follows the provider's official OS-specific instructions.

## Requirements

- Visual Studio Code 1.125.0 or later.
- Node.js 20.19 or later for building the extension from source.
- A public HTTPS origin for remote MCP clients. Managed providers can supply this origin automatically.
- For ngrok or Cloudflare Tunnel, install the corresponding CLI on the **VS Code extension host**.

In Remote SSH, WSL or a Dev Container, the extension host may run on a different operating system from the desktop UI. Install the tunnel CLI on the host running this extension, not merely on the computer displaying VS Code. The optional executable-path fields refer to paths on that extension host.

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

### External / Manual

1. Select **External / Manual**.
2. Enter the public HTTPS origin, without a path, in **Public HTTPS URL**.
3. Set the local port used by MCP-IO.
4. Save the connection.
5. Start your external reverse proxy or tunnel separately, forwarding to the displayed loopback target.

MCP-IO validates the HTTPS origin but does not start, stop or monitor an externally managed process. This preserves the existing manual workflow.

### ngrok

1. Install ngrok on the VS Code extension host: [ngrok downloads](https://ngrok.com/download).
2. Select **ngrok** and choose **Check CLI**. If it is not found, use **Open official installation guide**, install it on the extension host, then select **Check CLI** again.
3. Optionally provide an absolute executable path if ngrok is not available through the extension host's PATH.
4. Select **Save / Replace token**. VS Code opens a password input; the Authtoken is stored directly in VS Code SecretStorage.
5. Optionally enter a reserved HTTPS domain. Leave it blank to use the stable Dev Domain assigned to your ngrok account.
6. Save provider settings and select **Start server + tunnel**.

MCP-IO starts ngrok with the Authtoken in its child-process environment, keeps the Agent API bound to loopback, and discovers the active HTTPS origin from the Agent API. It does not parse console output to guess the URL.

### Cloudflare Tunnel

1. Install `cloudflared` on the VS Code extension host: [Cloudflare Tunnel downloads](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/downloads/).
2. Select **Cloudflare Tunnel** and choose **Check CLI**. Install on the extension host if needed, then check again.
3. Enter the Cloudflare **Account ID**, **Zone ID**, public hostname and a dedicated tunnel name.
4. Create a scoped Cloudflare API token with:
   - **Cloudflare Tunnel: Edit** (Tunnel Write) for the selected account.
   - **DNS: Read** and **DNS: Edit** (DNS Write) scoped to the selected zone.
5. Select **Save / Replace token**. VS Code opens a password input and stores the API token directly in SecretStorage.
6. Choose **Check setup** to validate the token against the selected account/zone and verify the hostname belongs to that zone.
7. Save provider settings and select **Start server + tunnel**.

MCP-IO creates or reuses the dedicated remotely-managed tunnel, updates only its MCP-IO ingress route, creates or reuses the hostname's proxied CNAME record, retrieves the connector token and stores it in SecretStorage. The local MCP-IO listener is started before the `cloudflared` connector.

The tunnel ID is shown in Connections after provisioning. Stopping MCP-IO stops the connector process but **does not delete** the Cloudflare tunnel or DNS record.

MCP-IO refuses to overwrite unrelated ingress rules or DNS records. If the hostname already has conflicting A, AAAA or CNAME records, review those records in Cloudflare DNS and resolve the conflict manually or choose another hostname. No unrelated record is deleted.

## Starting, stopping and restarting

- **Start server + tunnel** starts MCP-IO and the selected managed provider in the required order.
- **Start tunnel** starts or repairs the managed tunnel when the local MCP-IO server is already running.
- **Stop tunnel** stops only the managed tunnel; the local MCP-IO server remains running.
- **Restart tunnel** restarts the provider. If its public origin changes, MCP-IO also restarts the server so OAuth issuer and protected-resource metadata remain consistent.
- **Stop server + tunnel** stops the managed tunnel before closing the local server.
- External / Manual mode does not expose managed tunnel-process controls.

The Connections view reports server and tunnel status separately, along with the active public endpoint, local forwarding target, CLI status, last connection time and actionable errors. A running local server does not imply that a tunnel is connected.

Changing the provider, public origin or local port requires a coordinated restart. Reconnect the MCP client if the public origin changes.

## Settings

| Setting | Description |
|---|---|
| `mcp-io.port` | Local HTTP listener port and managed tunnel forwarding target. |
| `mcp-io.publicUrl` | Public HTTPS origin used by External / Manual mode. Managed providers supply their own origin. |
| `mcp-io.readOnly` | Keeps workspace mutation tools disabled. |
| `mcp-io.enableExec` | Controls the approved command/process tools. |
| `mcp-io.allowedOrigins` | Exact browser origins allowed by the local HTTP boundary. |

Non-secret tunnel settings and Cloudflare resource identifiers are stored in VS Code extension state. ngrok Authtokens, Cloudflare API tokens and Cloudflare connector tokens are stored in VS Code SecretStorage. Secrets are not included in webview state or webview messages.

## Troubleshooting

- **CLI not found:** install the binary on the extension host, not only on the desktop UI machine. Use the executable-path override if needed, then select **Check CLI**.
- **ngrok authentication fails:** replace the Authtoken and retry. The account token is validated when the ngrok process starts.
- **Cloudflare account or zone mismatch:** confirm the Account ID, Zone ID and hostname. The hostname must belong to the selected zone.
- **Cloudflare permission error:** confirm Tunnel Write on the selected account and DNS Read/Write on the selected zone. Tunnel write permissions are exercised during provisioning.
- **DNS conflict:** inspect existing A, AAAA and CNAME records for the hostname. MCP-IO intentionally refuses to overwrite records it cannot prove it owns.
- **Tunnel configured but not connected:** check the MCP-IO Output channel for CLI startup, connector health and public HTTPS reachability errors.
- **OAuth client stops connecting after a domain change:** restart MCP-IO and reconnect the MCP client so it uses the current public issuer.

## Commands

- `MCP-IO: Start Server`
- `MCP-IO: Stop Server`
- `MCP-IO: Restart Server`
- `MCP-IO: Show Output`

Tunnel-specific actions are available from the Connections sidebar.

## Security notes

- Provider credentials are entered through VS Code's host password input, launched from the sidebar. Secret values are never sent in ordinary webview messages.
- Credentials are stored in SecretStorage, not workspace files, repository files, `.env` files or ordinary VS Code settings.
- Managed processes are launched with argument arrays and `shell: false`.
- Provider tokens are passed through child-process environment variables, never command-line arguments.
- Process output is bounded and credential-redacted.
- MCP-IO stops only processes it started. It does not kill unrelated ngrok or cloudflared processes.
- Cloudflare tunnel and DNS resources are preserved on Stop and extension deactivation. MCP-IO does not silently delete provider-side resources.
