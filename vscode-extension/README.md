# LocalBridge VS Code Extension

The LocalBridge VS Code extension runs the shared MCP server inside the VS Code extension host and adds editor/language-service tools. It is a separate npm package in the same repository, not a second MCP implementation: the extension imports the public API from the root `localbridge-mcp` package.

## Control Center

The extension contributes a **LocalBridge** Activity Bar container with a sidebar Control Center:

- **Overview:** Start/stop the MCP server, inspect its status and selected workspace, and copy the local MCP endpoint.
- **Connections:** View the configured public HTTPS origin and MCP endpoint, copy connection addresses, and see the tunnel forwarding target.
- **Approvals:** Review pending local owner approvals and approve or deny each exact operation. Requests expire after 60 seconds and are denied automatically when the extension stops.
- **Settings:** Edit the port, public URL, read-only mode, execution policy, command timeout, and command allow/deny lists from the sidebar. Settings are saved to VS Code User settings. Changes to a running server are marked as requiring a restart.

The sidebar communicates with the extension host through validated Webview messages. It does not access the MCP server or approve operations directly. Approval decisions are resolved by the extension-host approval provider.

## Shared MCP implementation

The root `src/` package contains the reusable workspace engine, MCP tools, HTTP transport, OAuth server, process manager, policy and approval abstractions. The standalone CLI uses `src/main.ts`. The VS Code extension uses `createHttpApp()` and `startHttpServer()` from the same package, then injects VS Code editor/LSP tools and a VS Code approval provider.

The standalone package does not import the VS Code API. The six VS Code-specific tools are registered only while LocalBridge is running inside VS Code:

- `lsp_document_symbols`
- `lsp_go_to_definition`
- `lsp_find_references`
- `lsp_hover`
- `get_active_editor`
- `get_diagnostics`

## Development build

From the repository root:

```powershell
npm install
npm install --prefix vscode-extension
npm run check
npm run build:vscode
```

The root `build:vscode` script builds the shared MCP package first, then compiles and bundles the extension. Open the `vscode-extension` folder in VS Code and press **F5** to launch the Extension Development Host. The included pre-launch task runs the combined root-and-extension build, so a clean checkout does not depend on an old `dist/` folder.

For packaging, run the extension's `vscode:prepublish` script and use `vsce package` after the manifest and distribution assets have been reviewed.

## Configure and start

1. Open a project folder in VS Code.
2. Open the **LocalBridge** Activity Bar view.
3. In **Settings**, set the stable public HTTPS origin and review the port and policy settings.
4. Start LocalBridge from **Overview**.
5. Configure Cloudflare Tunnel or ngrok separately to forward the public origin to the local target shown in **Connections**.
6. Connect your MCP client using the public MCP endpoint shown in the sidebar and complete OAuth authorization.

The extension does not start or configure Cloudflare Tunnel/ngrok. The public URL must be stable because OAuth resource URLs are bound to the configured origin.

The existing commands remain available in the Command Palette:

- **LocalBridge: Start MCP Server**
- **LocalBridge: Stop MCP Server**
- **LocalBridge: Show Server Status**

## Local approvals

All VS Code-hosted owner approvals appear in the sidebar's **Approvals** section. Each card shows the requested action, summary, affected paths, undo availability and any warning. Each decision applies to that request only. Dismissing the sidebar does not approve a request; unresolved requests expire after 60 seconds, and all pending requests are denied when LocalBridge stops or the extension deactivates.

## Workspace boundary

Choose the folder the remote client is allowed to access when starting the server. With multiple workspace folders, LocalBridge asks you to select one and remembers the previous selection. Editor/LSP requests, active editor details and diagnostics are filtered to that selected workspace. Secret-like file paths and paths outside the selected workspace are omitted.

`read_terminal` reports output only from processes started and tracked by LocalBridge. It does not read arbitrary integrated terminals or unrelated operating-system processes.

## Important execution warning

Command execution and managed processes are not an operating-system sandbox. They run as the VS Code user and may access resources available to that account. Keep `localbridge.enableExec` disabled unless required and only expose a trusted workspace.

## Verification

The TypeScript extension build and bundle are automated. A real Extension Development Host smoke test is still required to verify the Activity Bar view, Webview interactions, approval presentation and server lifecycle in the VS Code UI.
