# Contributing to MCP-IO

This guide covers the source repository. For user installation and configuration, start with the [README](./README.md).

## Development requirements

- Node.js 20 or newer and npm.
- Git.
- VS Code 1.125.0 or newer for extension development and UI smoke tests.

## Set up the repository

```powershell
git clone https://github.com/Danushka-Madushan/mcp-io.git
Set-Location mcp-io
npm install
npm install --prefix vscode-extension
```

Copy `.env.example` to `.env` only when you need to run the standalone server locally. Never commit `.env` or real OAuth/tunnel credentials.

## Common commands

Run these from the repository root:

| Command | Purpose |
|---|---|
| `npm run typecheck` | TypeScript validation for the server and shared package. |
| `npm run lint` | Static lint checks across server, tests and extension sources. |
| `npm test` | Run the automated Node.js test suite. |
| `npm run check` | Run typecheck, lint and tests. |
| `npm run build` | Build the standalone package into `dist/`. |
| `npm run build:vscode` | Build the standalone package, then compile and bundle the VS Code extension. |
| `npm run conformance:server` | Start the loopback-only, unauthenticated protocol test harness. |

To smoke-test the extension UI, open `vscode-extension` in VS Code and press **F5**. The launch configuration runs the combined build first. Verify the Activity Bar view, server start/stop lifecycle, connection details, settings persistence and approval interactions in the Extension Development Host.

## Protocol conformance harness

The local harness is intended only for protocol testing. It creates an empty temporary workspace, bypasses OAuth and binds to `127.0.0.1`. **Never expose it through a public tunnel or reverse proxy.**

In one PowerShell window:

```powershell
$env:CONFORMANCE_PORT = '3400'
npm run conformance:server
```

In another window, run the desired checks against `http://127.0.0.1:3400/mcp`:

```powershell
npx --yes @modelcontextprotocol/inspector@latest --cli --protocol-era modern --server-url http://127.0.0.1:3400/mcp --transport http --method tools/list --strict
npx --yes @modelcontextprotocol/inspector@latest --cli --protocol-era legacy --server-url http://127.0.0.1:3400/mcp --transport http --method tools/list --strict
npx --yes @modelcontextprotocol/conformance@alpha server --url http://127.0.0.1:3400/mcp --scenario server-stateless
```

Stop the harness with Ctrl+C. Do not treat a passing subset of scenarios as proof of complete protocol conformance.

## Repository layout

- `src/` contains the shared server, workspace policy, OAuth, MCP tools and standalone entry point.
- `tests/` contains server, policy, authentication, tool and protocol-support tests.
- `vscode-extension/src/` contains the VS Code extension host adapter, Control Center and editor/LSP tools.
- `vscode-extension/media/` contains the sidebar assets.
- `dist/` and `vscode-extension/dist/` are generated build output and should not be edited by hand.

## Security and change hygiene

- Keep workspace access checks and approval gates intact when changing tool behavior.
- Do not log access tokens, credentials, file contents or command secrets.
- Treat command execution as arbitrary code execution with the permissions of the MCP-IO process, not as a sandbox.
- Add regression tests for security-sensitive changes, including path traversal, symlinks, sensitive files, OAuth scope handling and approval bypasses.
- Do not put internal planning notes, local tunnel hostnames, private test results or credentials in end-user documentation.
- Before opening a pull request, run `npm run check` and `npm run build:vscode` when the change touches shared or extension code.

## Packaging notes

The root package is named `mcp-io`; the VS Code extension package is `mcp-io-vscode`. The VS Code manifest currently uses `mcp-io` as its publisher identifier. Publishing to the Visual Studio Marketplace requires that identifier to be registered and controlled by the release owner. The repository does not currently declare an open-source license; check with the project owner before redistributing code.