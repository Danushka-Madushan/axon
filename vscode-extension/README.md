# LocalBridge VS Code Extension

This package runs the LocalBridge MCP HTTP server from the VS Code extension host and adds the VS Code-only tools:

- `lsp_document_symbols`
- `lsp_go_to_definition`
- `lsp_find_references`
- `lsp_hover`
- `get_active_editor`
- `get_diagnostics`

The standalone LocalBridge package does not import VS Code or register these tools. They are injected only by this extension while it is running inside VS Code.

## Development build

From the repository root:

```powershell
npm run build
npm install --prefix vscode-extension
npm run build:vscode
```

Then open the `vscode-extension` folder in VS Code and press **F5** to launch the Extension Development Host using the included launch configuration. To package it for distribution, use `vsce package` after the package has been reviewed.

## Configure

Set these values in VS Code User or Workspace Settings:

- `localbridge.publicUrl`: the stable HTTPS origin used for OAuth.
- `localbridge.port`: the loopback port the tunnel forwards to (default 3000).
- `localbridge.readOnly`: disable all write and execution capabilities.
- `localbridge.allowMutationsWithReadScope`: permit read-scope clients such as Gemini to see file mutation tools; every mutation still requires a local approval.
- `localbridge.enableExec`: disabled by default. When enabled, a client must also receive `workspace:exec`, and the owner must approve sensitive operations.

The extension does not start or configure Cloudflare Tunnel/ngrok. Configure your tunnel separately so the public HTTPS origin forwards to `http://127.0.0.1:<port>`.

Use the commands **LocalBridge: Start MCP Server**, **LocalBridge: Stop MCP Server**, and **LocalBridge: Show Server Status**.

## Local approvals

VS Code-hosted approvals appear in a modal confirmation showing the complete operation summary, paths and warning. Each operation is denied when dismissed, when VS Code closes the server, or after 60 seconds. Approval applies to the displayed operation only.

## Workspace boundary

Choose the folder the remote client is allowed to access when starting the server. Editor/LSP requests, active editor details and diagnostics are filtered to that selected workspace. Secret-like file paths and paths outside the selected workspace are omitted.

`read_terminal` reports output only from processes started and tracked by LocalBridge. It does not read arbitrary integrated terminals or unrelated operating-system processes.

## Important execution warning

Command execution and managed processes are not an operating-system sandbox. They run as the VS Code user and may access resources available to that account. Keep `localbridge.enableExec` disabled unless required and only expose a trusted workspace.
