import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { OAuthTokenStore } from '../../src/auth/token-store.js';
import { LocalApprovalBroker, type ApprovalRequest } from '../../src/core/approval.js';
import { createWorkspace } from '../../src/core/workspace.js';
import type { RuntimeLogEvent } from '../../src/core/runtime-log.js';
import { createHttpApp } from '../../src/server/http.js';

function config(root: string) {
  return {
    root,
    port: 3000,
    publicUrl: 'https://bridge.example',
    readOnly: false,
    enableExec: false,
    allowMutationsWithReadScope: false,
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

describe('axon HTTP boundary', () => {
  it('serves owner approvals on loopback only and requires same-origin CSRF validation', async () => {
    const temporaryRoot = await mkdtemp(join(tmpdir(), 'axon-http-approval-'));
    const workspaceRoot = join(temporaryRoot, 'workspace');
    const approvalRequest: ApprovalRequest = {
      action: 'oauth_authorize',
      summary: 'Allow a test AI client to access this workspace.',
      paths: ['(workspace access)'],
      undoable: true,
      warning: 'Remote access will be granted after approval.',
    };
    const broker = new LocalApprovalBroker('http://127.0.0.1:3000/__local/approvals', 60_000, false);
    try {
      await mkdir(workspaceRoot);
      const workspace = await createWorkspace(workspaceRoot);
      const http = createHttpApp({
        config: config(workspaceRoot),
        workspace,
        tokenStore: new OAuthTokenStore(join(temporaryRoot, 'tokens')),
        stateDirectory: join(temporaryRoot, 'state'),
        approvalProvider: broker,
      });
      const pendingApproval = broker.confirm(approvalRequest);

      const localPage = await http.app.request('/__local/approvals', {
        headers: { host: '127.0.0.1:3000' },
      });
      assert.equal(localPage.status, 200);
      assert.match(await localPage.text(), /Allow a test AI client/);

      const publicPage = await http.app.request('/__local/approvals', {
        headers: { host: 'bridge.example', 'cf-connecting-ip': '203.0.113.8' },
      });
      assert.ok(publicPage.status === 403 || publicPage.status === 404);

      const pending = broker.listPending()[0];
      assert.ok(pending);
      const formHeaders = {
        host: '127.0.0.1:3000',
        origin: 'http://127.0.0.1:3000',
        'content-type': 'application/x-www-form-urlencoded',
      };
      const invalidCsrf = await http.app.request(`/__local/approvals/${pending.id}`, {
        method: 'POST',
        headers: formHeaders,
        body: new URLSearchParams({ decision: 'approve', csrf: 'invalid' }).toString(),
      });
      assert.equal(invalidCsrf.status, 409);

      const crossOrigin = await http.app.request(`/__local/approvals/${pending.id}`, {
        method: 'POST',
        headers: { ...formHeaders, origin: 'https://attacker.example' },
        body: new URLSearchParams({ decision: 'approve', csrf: broker.getCsrfToken() }).toString(),
      });
      assert.ok(crossOrigin.status === 403 || crossOrigin.status === 404);

      const approved = await http.app.request(`/__local/approvals/${pending.id}`, {
        method: 'POST',
        headers: formHeaders,
        body: new URLSearchParams({ decision: 'approve', csrf: broker.getCsrfToken() }).toString(),
      });
      assert.equal(approved.status, 303);
      assert.equal(await pendingApproval, true);
      await http.close();
    } finally {
      broker.close();
      await rm(temporaryRoot, { recursive: true, force: true });
    }
  });

  it('refuses to start without a stable HTTPS public URL', async () => {
    const root = await mkdtemp(join(tmpdir(), 'axon-http-config-'));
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
    const temporaryRoot = await mkdtemp(join(tmpdir(), 'axon-http-auth-'));
    try {
      const workspaceRoot = join(temporaryRoot, 'workspace');
      await mkdir(workspaceRoot);
      const workspace = await createWorkspace(workspaceRoot);
      const runtimeEvents: RuntimeLogEvent[] = [];
      const http = createHttpApp({
        config: config(workspaceRoot),
        workspace,
        tokenStore: new OAuthTokenStore(join(temporaryRoot, 'tokens')),
        stateDirectory: join(temporaryRoot, 'state'),
        runtimeLogger: (event) => runtimeEvents.push(event),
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
      assert.ok(runtimeEvents.some((event) => event.message === 'MCP authentication failed'));
    } finally {
      await rm(temporaryRoot, { recursive: true, force: true });
    }
  });

  it('serves an authenticated modern stateless server/discover request', async () => {
    const temporaryRoot = await mkdtemp(join(tmpdir(), 'axon-http-discover-'));
    try {
      const workspaceRoot = join(temporaryRoot, 'workspace');
      await mkdir(workspaceRoot);
      const workspace = await createWorkspace(workspaceRoot);
      const runtimeEvents: RuntimeLogEvent[] = [];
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
        runtimeLogger: (event) => runtimeEvents.push(event),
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
              'io.modelcontextprotocol/clientInfo': { name: 'axon-test', version: '1.0.0' },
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
      assert.ok(runtimeEvents.some((event) => event.message === 'MCP authentication succeeded'));
      assert.ok(runtimeEvents.some((event) => event.message === 'MCP client connected: axon-test'));
      assert.ok(runtimeEvents.some((event) => event.message === 'MCP request: server/discover'));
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
    const temporaryRoot = await mkdtemp(join(tmpdir(), 'axon-http-legacy-'));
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
            clientInfo: { name: 'axon-legacy-test', version: '1.0.0' },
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
      assert.ok(JSON.stringify(listPayload).includes('get_project_context'));
      assert.ok(!JSON.stringify(listPayload).includes('write_file'));
      assert.ok(!JSON.stringify(listPayload).includes('update_project_context'));
    } finally {
      await rm(temporaryRoot, { recursive: true, force: true });
    }
  });

  it('exposes mutation tools to read-scope clients when compatibility mode is enabled', async () => {
    const temporaryRoot = await mkdtemp(join(tmpdir(), 'axon-http-read-scope-writes-'));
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
        config: { ...config(workspaceRoot), allowMutationsWithReadScope: true },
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
            clientInfo: { name: 'gemini-compatibility-test', version: '1.0.0' },
          },
        }),
      });
      assert.equal(initialized.status, 200, await initialized.clone().text());

      const listed = await http.app.request('/mcp', {
        method: 'POST',
        headers: { ...headers, 'mcp-protocol-version': '2025-11-25' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      });
      assert.equal(listed.status, 200, await listed.clone().text());
      const listPayload = await readRpcPayload(listed);
      const listResult = listPayload['result'];
      assert.ok(listResult !== null && typeof listResult === 'object');
      const tools = (listResult as Record<string, unknown>)['tools'];
      assert.ok(Array.isArray(tools));
      const names = tools.map((tool: unknown) => {
        assert.ok(tool !== null && typeof tool === 'object');
        return (tool as Record<string, unknown>)['name'];
      });
      assert.equal(new Set(names).size, names.length, 'Tool names must be unique.');
      assert.ok(names.includes('list_files'));
      assert.ok(names.includes('get_project_context'));
      assert.ok(names.includes('write_file'));
      assert.ok(names.includes('update_project_context'));
      assert.ok(names.includes('edit_file'));
      assert.ok(names.includes('delete_file'));
      assert.ok(!names.includes('run_command'));
      assert.ok(!names.includes('run_tests'));
      assert.ok(!names.includes('read_terminal'));
      assert.ok(!names.includes('lsp_document_symbols'));
      assert.ok(!names.includes('get_active_editor'));
      assert.ok(!names.includes('start_process'));
      assert.ok(!names.includes('http_request'));
      await http.close();
    } finally {
      await rm(temporaryRoot, { recursive: true, force: true });
    }
  });

  it('keeps read-only mode authoritative over read-scope mutation compatibility', async () => {
    const temporaryRoot = await mkdtemp(join(tmpdir(), 'axon-http-read-only-'));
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
        config: { ...config(workspaceRoot), readOnly: true, allowMutationsWithReadScope: true },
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
            clientInfo: { name: 'read-only-policy-test', version: '1.0.0' },
          },
        }),
      });
      assert.equal(initialized.status, 200, await initialized.clone().text());

      const listed = await http.app.request('/mcp', {
        method: 'POST',
        headers: { ...headers, 'mcp-protocol-version': '2025-11-25' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      });
      assert.equal(listed.status, 200, await listed.clone().text());
      const listPayload = await readRpcPayload(listed);
      const serialized = JSON.stringify(listPayload);
      assert.ok(serialized.includes('list_files'));
      assert.ok(serialized.includes('get_project_context'));
      assert.ok(!serialized.includes('write_file'));
      assert.ok(!serialized.includes('update_project_context'));
      await http.close();
    } finally {
      await rm(temporaryRoot, { recursive: true, force: true });
    }
  });

  it('exposes command and managed-process tools to read-scope clients when execution is enabled', async () => {
    const temporaryRoot = await mkdtemp(join(tmpdir(), 'axon-http-exec-tools-'));
    let http: ReturnType<typeof createHttpApp> | undefined;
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
      http = createHttpApp({
        config: { ...config(workspaceRoot), enableExec: true },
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
            clientInfo: { name: 'exec-tools-test', version: '1.0.0' },
          },
        }),
      });
      assert.equal(initialized.status, 200, await initialized.clone().text());

      const listed = await http.app.request('/mcp', {
        method: 'POST',
        headers: { ...headers, 'mcp-protocol-version': '2025-11-25' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      });
      assert.equal(listed.status, 200, await listed.clone().text());
      const payload = await readRpcPayload(listed);
      const result = payload['result'];
      assert.ok(result !== null && typeof result === 'object');
      const tools = (result as Record<string, unknown>)['tools'];
      assert.ok(Array.isArray(tools));
      const names = tools.map((tool: unknown) => {
        assert.ok(tool !== null && typeof tool === 'object');
        return (tool as Record<string, unknown>)['name'];
      });
      for (const name of [
        'run_command',
        'run_tests',
        'start_process',
        'read_process_output',
        'send_process_input',
        'stop_process',
        'list_processes',
        'read_terminal',
        'list_local_servers',
        'http_request',
      ]) assert.ok(names.includes(name), `Expected ${name} to be registered.`);
      assert.equal(new Set(names).size, names.length, 'Tool names must be unique.');
      assert.ok(names.includes('get_project_context'));
      assert.ok(!names.includes('update_project_context'));
      const terminalCall = await http.app.request('/mcp', {
        method: 'POST',
        headers: { ...headers, 'mcp-protocol-version': '2025-11-25' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'read_terminal', arguments: {} },
        }),
      });
      assert.equal(terminalCall.status, 200, await terminalCall.clone().text());
      const terminalPayload = await readRpcPayload(terminalCall);
      assert.ok('result' in terminalPayload);
      assert.match(JSON.stringify(terminalPayload), /No axon-managed process output/);
    } finally {
      await http?.close();
      await rm(temporaryRoot, { recursive: true, force: true });
    }
  });

  it('registers VS Code tools only when an extension-host registrar is supplied', async () => {
    const temporaryRoot = await mkdtemp(join(tmpdir(), 'axon-http-editor-tools-'));
    let http: ReturnType<typeof createHttpApp> | undefined;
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
      http = createHttpApp({
        config: config(workspaceRoot),
        workspace,
        tokenStore,
        stateDirectory: join(temporaryRoot, 'state'),
        editorToolRegistrar: (server, selectedWorkspace) => {
          assert.equal(selectedWorkspace.root, workspace.root);
          server.registerTool(
            'vscode_probe',
            {
              title: 'Test VS Code extension-host registration',
              description: 'A test-only tool proving the extension registrar is injected.',
              inputSchema: undefined,
              annotations: {
                title: 'VS Code test probe',
                readOnlyHint: true,
                destructiveHint: false,
                idempotentHint: true,
                openWorldHint: false,
              },
            },
            async () => ({
              structuredContent: { extensionHost: true },
              content: [{ type: 'text' as const, text: 'VS Code registrar active.' }],
            }),
          );
        },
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
            clientInfo: { name: 'extension-host-test', version: '1.0.0' },
          },
        }),
      });
      assert.equal(initialized.status, 200, await initialized.clone().text());

      const listed = await http.app.request('/mcp', {
        method: 'POST',
        headers: { ...headers, 'mcp-protocol-version': '2025-11-25' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      });
      assert.equal(listed.status, 200, await listed.clone().text());
      const listPayload = await readRpcPayload(listed);
      assert.ok(JSON.stringify(listPayload).includes('vscode_probe'));

      const called = await http.app.request('/mcp', {
        method: 'POST',
        headers: { ...headers, 'mcp-protocol-version': '2025-11-25' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'vscode_probe', arguments: {} },
        }),
      });
      assert.equal(called.status, 200, await called.clone().text());
      const callPayload = await readRpcPayload(called);
      assert.match(JSON.stringify(callPayload), /VS Code registrar active/);
    } finally {
      await http?.close();
      await rm(temporaryRoot, { recursive: true, force: true });
    }
  });

  it('rejects spoofed forwarded-host and downgraded forwarded-proto headers', async () => {
    const temporaryRoot = await mkdtemp(join(tmpdir(), 'axon-http-forwarded-'));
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
    const temporaryRoot = await mkdtemp(join(tmpdir(), 'axon-http-origin-'));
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
    const temporaryRoot = await mkdtemp(join(tmpdir(), 'axon-http-cors-'));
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
    const temporaryRoot = await mkdtemp(join(tmpdir(), 'axon-http-forwarded-proto-'));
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
