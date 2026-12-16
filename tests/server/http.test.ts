import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { OAuthTokenStore } from '../../src/auth/token-store.js';
import { createWorkspace } from '../../src/core/workspace.js';
import { createHttpApp } from '../../src/server/http.js';

function config(root: string) {
  return {
    root,
    port: 3000,
    publicUrl: 'https://bridge.example',
    readOnly: false,
    enableExec: false,
    allowedOrigins: ['https://chat.example'],
    allowedCommands: ['node', 'npm'],
    deniedCommands: ['cmd', 'powershell'],
    commandTimeoutMs: 30_000,
  };
}

async function readRpcPayload(response: Response): Promise<Record<string, unknown>> {
  const body = await response.text();
  let payload: unknown;
  if (response.headers.get('content-type')?.includes('text/event-stream')) {
    const dataLine = body.split(/\r?\n/).find((line) => line.startsWith('data:'));
    if (!dataLine) throw new Error(`Expected an MCP message event, received: ${body}`);
    payload = JSON.parse(dataLine.slice('data:'.length).trim()) as unknown;
  } else {
    payload = JSON.parse(body) as unknown;
  }
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('Expected a JSON-RPC response object.');
  }
  return payload as Record<string, unknown>;
}

describe('LocalBridge HTTP boundary', () => {
  it('refuses to start without a stable HTTPS public URL', async () => {
    const root = await mkdtemp(join(tmpdir(), 'localbridge-http-config-'));
    try {
      const workspace = await createWorkspace(root);
      assert.throws(() => createHttpApp({
        config: { ...config(root), publicUrl: undefined },
        workspace,
      }), /PUBLIC_URL is required/i);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('challenges unauthenticated MCP requests and advertises protected-resource metadata', async () => {
    const temporaryRoot = await mkdtemp(join(tmpdir(), 'localbridge-http-auth-'));
    try {
      const workspaceRoot = join(temporaryRoot, 'workspace');
      await mkdir(workspaceRoot);
      const workspace = await createWorkspace(workspaceRoot);
      const http = createHttpApp({
        config: config(workspaceRoot),
        workspace,
        tokenStore: new OAuthTokenStore(join(temporaryRoot, 'tokens')),
        stateDirectory: join(temporaryRoot, 'state'),
      });

      const response = await http.app.request('/mcp', {
        method: 'POST',
        headers: {
          host: 'bridge.example',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      });
      assert.equal(response.status, 401);
      assert.match(response.headers.get('www-authenticate') ?? '', /resource_metadata=/i);
    } finally {
      await rm(temporaryRoot, { recursive: true, force: true });
    }
  });

  it('serves an authenticated modern stateless server/discover request', async () => {
    const temporaryRoot = await mkdtemp(join(tmpdir(), 'localbridge-http-discover-'));
    try {
      const workspaceRoot = join(temporaryRoot, 'workspace');
      await mkdir(workspaceRoot);
      const workspace = await createWorkspace(workspaceRoot);
      const tokenStore = new OAuthTokenStore(join(temporaryRoot, 'tokens'));
      const issued = await tokenStore.issue(
        'https://client.example/metadata.json',
        'https://bridge.example/mcp',
        ['workspace:read'],
      );
      const http = createHttpApp({
        config: config(workspaceRoot),
        workspace,
        tokenStore,
        stateDirectory: join(temporaryRoot, 'state'),
      });

      const response = await http.app.request('/mcp', {
        method: 'POST',
        headers: {
          host: 'bridge.example',
          authorization: `Bearer ${issued.access_token}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-protocol-version': '2026-07-28',
          'mcp-method': 'server/discover',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'server/discover',
          params: {
            _meta: {
              'io.modelcontextprotocol/protocolVersion': '2026-07-28',
              'io.modelcontextprotocol/clientInfo': { name: 'localbridge-test', version: '1.0.0' },
              'io.modelcontextprotocol/clientCapabilities': {},
            },
          },
        }),
      });

      assert.equal(response.status, 200, await response.clone().text());
      const responsePayload = await readRpcPayload(response);
      assert.equal(responsePayload['jsonrpc'], '2.0');
      assert.equal(responsePayload['id'], 1);
      assert.ok(responsePayload['result'] !== null && typeof responsePayload['result'] === 'object');
      const discoverResult = responsePayload['result'] as Record<string, unknown>;
      assert.deepEqual(
        (discoverResult['capabilities'] as Record<string, unknown>)['tools'],
        { listChanged: false },
      );
    } finally {
      await rm(temporaryRoot, { recursive: true, force: true });
    }
  });

  it('keeps the 2025 stateless initialize and tools/list fallback working', async () => {
    const temporaryRoot = await mkdtemp(join(tmpdir(), 'localbridge-http-legacy-'));
    try {
      const workspaceRoot = join(temporaryRoot, 'workspace');
      await mkdir(workspaceRoot);
      const workspace = await createWorkspace(workspaceRoot);
      const tokenStore = new OAuthTokenStore(join(temporaryRoot, 'tokens'));
      const issued = await tokenStore.issue(
        'https://client.example/metadata.json',
        'https://bridge.example/mcp',
        ['workspace:read'],
      );
      const http = createHttpApp({
        config: config(workspaceRoot),
        workspace,
        tokenStore,
        stateDirectory: join(temporaryRoot, 'state'),
      });
      const headers = {
        host: 'bridge.example',
        authorization: `Bearer ${issued.access_token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      };

      const initialized = await http.app.request('/mcp', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-11-25',
            capabilities: {},
            clientInfo: { name: 'localbridge-legacy-test', version: '1.0.0' },
          },
        }),
      });
      assert.equal(initialized.status, 200, await initialized.clone().text());
      const initializePayload = await readRpcPayload(initialized);
      assert.ok('result' in initializePayload);

      const listed = await http.app.request('/mcp', {
        method: 'POST',
        headers: { ...headers, 'mcp-protocol-version': '2025-11-25' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      });
      assert.equal(listed.status, 200, await listed.clone().text());
      const listPayload = await readRpcPayload(listed);
      assert.ok('result' in listPayload);
      assert.ok(JSON.stringify(listPayload).includes('list_files'));
    } finally {
      await rm(temporaryRoot, { recursive: true, force: true });
    }
  });

  it('rejects spoofed forwarded-host and downgraded forwarded-proto headers', async () => {
    const temporaryRoot = await mkdtemp(join(tmpdir(), 'localbridge-http-forwarded-'));
    try {
      const workspaceRoot = join(temporaryRoot, 'workspace');
      await mkdir(workspaceRoot);
      const workspace = await createWorkspace(workspaceRoot);
      const http = createHttpApp({ config: config(workspaceRoot), workspace });

      const badHost = await http.app.request('/mcp', {
        method: 'POST',
        headers: {
          host: 'bridge.example',
          'x-forwarded-host': 'attacker.example',
          'x-forwarded-proto': 'https',
        },
        body: '{}',
      });
      assert.equal(badHost.status, 400);

      const badProto = await http.app.request('/mcp', {
        method: 'POST',
        headers: {
          host: 'bridge.example',
          'x-forwarded-host': 'bridge.example',
          'x-forwarded-proto': 'http',
        },
        body: '{}',
      });
      assert.equal(badProto.status, 400);
    } finally {
      await rm(temporaryRoot, { recursive: true, force: true });
    }
  });

  it('rejects unconfigured browser origins before the MCP handler', async () => {
    const temporaryRoot = await mkdtemp(join(tmpdir(), 'localbridge-http-origin-'));
    try {
      const workspaceRoot = join(temporaryRoot, 'workspace');
      await mkdir(workspaceRoot);
      const workspace = await createWorkspace(workspaceRoot);
      const http = createHttpApp({ config: config(workspaceRoot), workspace });
      const response = await http.app.request('/mcp', {
        method: 'POST',
        headers: {
          host: 'bridge.example',
          origin: 'https://attacker.example',
          'content-type': 'application/json',
        },
        body: '{}',
      });
      assert.equal(response.status, 403);
    } finally {
      await rm(temporaryRoot, { recursive: true, force: true });
    }
  });

  it('answers browser preflight requests only for an exactly configured origin', async () => {
    const temporaryRoot = await mkdtemp(join(tmpdir(), 'localbridge-http-cors-'));
    try {
      const workspaceRoot = join(temporaryRoot, 'workspace');
      await mkdir(workspaceRoot);
      const workspace = await createWorkspace(workspaceRoot);
      const http = createHttpApp({ config: config(workspaceRoot), workspace, stateDirectory: join(temporaryRoot, 'state') });
      const response = await http.app.request('/mcp', {
        method: 'OPTIONS',
        headers: {
          host: 'bridge.example',
          origin: 'https://chat.example',
          'access-control-request-method': 'POST',
          'access-control-request-headers': 'authorization,content-type,mcp-protocol-version,mcp-method',
        },
      });

      assert.equal(response.status, 204);
      assert.equal(response.headers.get('access-control-allow-origin'), 'https://chat.example');
      assert.match(response.headers.get('access-control-allow-headers') ?? '', /authorization/i);
      assert.match(response.headers.get('access-control-allow-headers') ?? '', /mcp-method/i);
      assert.match(response.headers.get('access-control-allow-headers') ?? '', /mcp-protocol-version/i);
    } finally {
      await rm(temporaryRoot, { recursive: true, force: true });
    }
  });

  it('rejects a non-HTTPS standardized Forwarded header', async () => {
    const temporaryRoot = await mkdtemp(join(tmpdir(), 'localbridge-http-forwarded-proto-'));
    try {
      const workspaceRoot = join(temporaryRoot, 'workspace');
      await mkdir(workspaceRoot);
      const workspace = await createWorkspace(workspaceRoot);
      const http = createHttpApp({ config: config(workspaceRoot), workspace });
      const response = await http.app.request('/mcp', {
        method: 'POST',
        headers: {
          host: 'bridge.example',
          forwarded: 'for=192.0.2.10;host=bridge.example;proto=http',
          'content-type': 'application/json',
        },
        body: '{}',
      });
      assert.equal(response.status, 400);
    } finally {
      await rm(temporaryRoot, { recursive: true, force: true });
    }
  });
});