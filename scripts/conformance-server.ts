/**
 * Local-only, unauthenticated harness for the official MCP conformance suite.
 * This deliberately bypasses LocalBridge's OAuth boundary so protocol
 * semantics can be tested independently. Never bind this fixture publicly.
 */
import { serve } from '@hono/node-server';
import { createMcpHonoApp } from '@modelcontextprotocol/hono';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWorkspace } from '../src/core/workspace.js';
import { createWorkspaceMcpServer } from '../src/server/create-server.js';

const port = Number(process.env['CONFORMANCE_PORT'] ?? '3400');
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  throw new Error('CONFORMANCE_PORT must be an integer from 1 to 65535.');
}

const root = await mkdtemp(join(tmpdir(), 'localbridge-conformance-'));
const workspace = await createWorkspace(root);
const handler = createMcpHandler(
  () => createWorkspaceMcpServer(workspace, { readOnly: true }),
  {
    legacy: 'stateless',
    onerror: (error) => process.stderr.write(`[conformance harness] ${error.message}\n`),
  },
);

const app = createMcpHonoApp({
  host: '127.0.0.1',
  allowedHosts: ['127.0.0.1', 'localhost'],
  maxRequestBodySize: 4 * 1024 * 1024,
});

app.all('/mcp', async (context) => {
  const parsedBody = (context as unknown as { get(key: 'parsedBody'): unknown }).get('parsedBody');
  return handler.fetch(context.req.raw, {
    ...(parsedBody === undefined ? {} : { parsedBody }),
  });
});

const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port });
let closing = false;

const close = async (): Promise<void> => {
  if (closing) return;
  closing = true;
  await handler.close();
  await new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
  await rm(root, { recursive: true, force: true });
};

process.once('SIGINT', () => { void close(); });
process.once('SIGTERM', () => { void close(); });
server.once('listening', () => {
  process.stderr.write(`[conformance harness] listening at http://127.0.0.1:${port}/mcp\n`);
});