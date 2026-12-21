#!/usr/bin/env node
import 'dotenv/config';
import { homedir } from 'node:os';
import { chmod, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { parseConfig, getHelpText } from './config/parse.js';
import { createWorkspace } from './core/workspace.js';
import { createHttpApp, startHttpServer } from './server/http.js';

async function main(): Promise<void> {
  const parsed = parseConfig();
  if (parsed.help) {
    process.stdout.write(getHelpText());
    return;
  }

  const workspace = await createWorkspace(parsed.config.root);
  const stateDirectory = join(homedir(), '.axon');
  await mkdir(stateDirectory, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') await chmod(stateDirectory, 0o700);
  const http = createHttpApp({ config: parsed.config, workspace, stateDirectory });
  const server = await startHttpServer(http.app, parsed.config.port).catch(async (error: unknown) => {
    await http.close();
    throw error;
  });
  let shuttingDown = false;

  process.stderr.write(`[axon] Workspace: ${workspace.root}\n`);
  process.stderr.write(`[axon] MCP endpoint: http://127.0.0.1:${parsed.config.port}/mcp\n`);
  process.stderr.write(`[axon] Public resource: ${http.resourceUrl.toString()}\n`);
  process.stderr.write(`[axon] Local owner approvals: http://127.0.0.1:${parsed.config.port}/__local/approvals (loopback only)\n`);
  process.stderr.write(`[axon] Read-only: ${parsed.config.readOnly ? 'yes' : 'no'}; command execution: ${parsed.config.enableExec && !parsed.config.readOnly ? 'enabled by policy (still requires workspace:exec scope and local approval)' : 'disabled'}\n`);
  process.stderr.write('[axon] Do not publish the tunnel URL until OAuth approval and token exchange have been tested with your intended client.\n');

  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    process.stderr.write(`[axon] Received ${signal}; closing HTTP and MCP handlers.\n`);
    await http.close();
    await new Promise<void>((resolvePromise, reject) => {
      server.close((error) => error ? reject(error) : resolvePromise());
    }).catch((error: unknown) => {
      process.stderr.write(`[axon] HTTP shutdown warning: ${error instanceof Error ? error.message : 'unknown error'}\n`);
    });
  };

  process.once('SIGINT', () => { void shutdown('SIGINT'); });
  process.once('SIGTERM', () => { void shutdown('SIGTERM'); });
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : 'Unknown startup error';
  process.stderr.write(`[axon] Startup failed: ${message}\n`);
  process.exitCode = 1;
});
