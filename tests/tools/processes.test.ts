import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, it } from 'node:test';
import { ApprovalService, type ApprovalProvider, type ApprovalRequest } from '../../src/core/approval.js';
import { createWorkspace } from '../../src/core/workspace.js';
import {
  ProcessManager,
  httpRequestInputSchema,
  startProcessInputSchema,
} from '../../src/tools/processes.js';

async function createManager(root: string, options: {
  enabled?: boolean;
  allowlist?: string[];
  approvalRequests?: ApprovalRequest[];
  serverPort?: number;
} = {}): Promise<ProcessManager> {
  const requests = options.approvalRequests;
  const provider: ApprovalProvider = {
    confirm: async (request) => {
      requests?.push(request);
      return true;
    },
  };
  const workspace = await createWorkspace(root);
  return new ProcessManager({
    workspace,
    approval: new ApprovalService({ readOnly: false, provider }),
    enabled: options.enabled ?? true,
    allowlist: options.allowlist ?? ['node', 'npm'],
    denylist: ['cmd', 'powershell', 'bash', 'sh'],
    maximumTimeoutMs: 5_000,
    serverPort: options.serverPort ?? 3000,
  });
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 4_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await delay(20);
  }
  throw new Error(`Condition did not become true within ${timeoutMs} ms.`);
}

describe('managed workspace processes', () => {
  it('starts an allowlisted child, captures bounded output and reports its lifecycle', async () => {
    const root = await mkdtemp(join(tmpdir(), 'localbridge-process-start-'));
    const requests: ApprovalRequest[] = [];
    const manager = await createManager(root, { approvalRequests: requests });
    try {
      const started = await manager.start(startProcessInputSchema.parse({
        command: 'node',
        args: ['-e', 'process.stdout.write("managed-ready")'],
      }));
      assert.match(started.processId, /^[0-9a-f-]{36}$/i);
      assert.equal(requests.length, 1);
      assert.equal(requests[0]?.action, 'start_process');
      assert.match(requests[0]?.summary ?? '', /node/);
      assert.match(requests[0]?.warning ?? '', /not an OS sandbox/i);

      await waitFor(() => manager.getOutput(started.processId).status !== 'running');
      const output = manager.getOutput(started.processId);
      assert.equal(output.status, 'exited');
      assert.equal(output.exitCode, 0);
      assert.equal(output.stdout, 'managed-ready');
      assert.equal(manager.list().activeCount, 0);
    } finally {
      await manager.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('rejects disabled operations and refuses process IDs from another manager', async () => {
    const root = await mkdtemp(join(tmpdir(), 'localbridge-process-disabled-'));
    const disabled = await createManager(root, { enabled: false });
    const enabled = await createManager(root);
    try {
      await assert.rejects(
        disabled.start({ command: 'node', args: ['-e', 'process.exit(0)'], cwd: '.' }),
        /ENABLE_EXEC=true/,
      );
      assert.throws(() => disabled.list(), /ENABLE_EXEC=true/);
      assert.throws(() => disabled.getOutput('00000000-0000-4000-8000-000000000000'), /ENABLE_EXEC=true/);
      assert.throws(() => enabled.getOutput('00000000-0000-4000-8000-000000000000'), /not found/i);
      await assert.rejects(disabled.listLocalServers(), /ENABLE_EXEC=true/);
    } finally {
      await Promise.all([disabled.close(), enabled.close()]);
      await rm(root, { recursive: true, force: true });
    }
  });

  it('shows and approves the exact stdin payload before sending it', async () => {
    const root = await mkdtemp(join(tmpdir(), 'localbridge-process-stdin-'));
    const requests: ApprovalRequest[] = [];
    const manager = await createManager(root, { approvalRequests: requests });
    try {
      const started = await manager.start({
        command: 'node',
        args: ['-e', 'process.stdin.setEncoding("utf8");process.stdin.on("data", value => { process.stdout.write("received:"+value); process.exit(0); });'],
        cwd: '.',
      });
      const sent = await manager.sendInput({ processId: started.processId, input: 'confirm-me\n' });
      assert.equal(sent.processId, started.processId);
      assert.equal(requests.length, 2);
      assert.equal(requests[1]?.action, 'send_process_input');
      assert.match(requests[1]?.summary ?? '', /Exact input: "confirm-me\\n"/);
      await waitFor(() => manager.getOutput(started.processId).status !== 'running');
      assert.equal(manager.getOutput(started.processId).stdout, 'received:confirm-me\n');
    } finally {
      await manager.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('stops only its own process and clears every managed process on shutdown', async () => {
    const root = await mkdtemp(join(tmpdir(), 'localbridge-process-stop-'));
    const manager = await createManager(root);
    try {
      const started = await manager.start({
        command: 'node',
        args: ['-e', 'setInterval(() => {}, 1000)'],
        cwd: '.',
      });
      const stopped = await manager.stop(started.processId);
      assert.equal(stopped.status, 'stopped');
      assert.equal(manager.getOutput(started.processId).status, 'stopped');

      const second = await manager.start({
        command: 'node',
        args: ['-e', 'setInterval(() => {}, 1000)'],
        cwd: '.',
      });
      await manager.close();
      assert.equal(manager.getOutput(second.processId).status, 'stopped');
      assert.equal(manager.list().activeCount, 0);
      await assert.rejects(
        manager.start({ command: 'node', args: ['-e', 'process.exit(0)'], cwd: '.' }),
        /shutting down/i,
      );
    } finally {
      await manager.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('keeps only the most recent output bytes and marks truncated streams', async () => {
    const root = await mkdtemp(join(tmpdir(), 'localbridge-process-output-'));
    const manager = await createManager(root);
    try {
      const started = await manager.start({
        command: 'node',
        args: ['-e', 'process.stdout.write("x".repeat(50000))'],
        cwd: '.',
      });
      await waitFor(() => manager.getOutput(started.processId).status !== 'running');
      const output = manager.getOutput(started.processId);
      assert.equal(Buffer.byteLength(output.stdout), 32 * 1024);
      assert.equal(output.stdoutTruncated, true);
      assert.equal(output.stdout, 'x'.repeat(32 * 1024));
    } finally {
      await manager.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('re-checks the active process cap after concurrent approvals', async () => {
    const root = await mkdtemp(join(tmpdir(), 'localbridge-process-cap-'));
    const manager = await createManager(root);
    try {
      const starts = await Promise.allSettled(Array.from({ length: 9 }, () => manager.start({
        command: 'node',
        args: ['-e', 'setInterval(() => {}, 1000)'],
        cwd: '.',
      })));
      const successful = starts.filter((result) => result.status === 'fulfilled');
      const rejected = starts.filter((result) => result.status === 'rejected');
      assert.equal(successful.length, 8);
      assert.equal(rejected.length, 1);
      assert.match(String((rejected[0] as PromiseRejectedResult).reason), /maximum of 8 active processes/i);
      assert.equal(manager.list().activeCount, 8);
    } finally {
      await manager.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('discovers a server announced by a managed process and makes approved loopback requests', async () => {
    const root = await mkdtemp(join(tmpdir(), 'localbridge-process-http-'));
    const requests: ApprovalRequest[] = [];
    const manager = await createManager(root, { approvalRequests: requests });
    try {
      const code = [
        'const http=require("node:http");',
        'const server=http.createServer((req,res)=>{',
        'let body="";req.on("data",chunk=>body+=chunk);',
        'req.on("end",()=>{res.setHeader("content-type","text/plain");res.end(req.method+":"+body)});',
        '});',
        'server.listen(0,"127.0.0.1",()=>console.log("http://127.0.0.1:"+server.address().port));',
      ].join('');
      const started = await manager.start({ command: 'node', args: ['-e', code], cwd: '.' });
      await waitFor(async () => (await manager.listLocalServers()).servers.length === 1);
      const server = (await manager.listLocalServers()).servers[0];
      assert.ok(server);
      assert.equal(server.processId, started.processId);

      const getResponse = await manager.requestLocal(httpRequestInputSchema.parse({
        method: 'GET',
        url: server.url,
      }));
      assert.equal(getResponse.status, 200);
      assert.equal(getResponse.body, 'GET:');

      const localhostAliasResponse = await manager.requestLocal({
        method: 'GET',
        url: server.url.replace('127.0.0.1', 'localhost'),
        headers: {},
      });
      assert.equal(localhostAliasResponse.status, 200);
      assert.equal(localhostAliasResponse.body, 'GET:');

      const postResponse = await manager.requestLocal(httpRequestInputSchema.parse({
        method: 'POST',
        url: server.url,
        headers: { 'content-type': 'text/plain' },
        body: 'payload',
      }));
      assert.equal(postResponse.status, 200);
      assert.equal(postResponse.body, 'POST:payload');
      const httpApproval = requests.find((request) => request.action === 'http_request' && request.summary.includes('POST'));
      assert.ok(httpApproval);
      assert.match(httpApproval.summary, /Exact input|Body: "payload"/);
    } finally {
      await manager.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('blocks off-loopback, untracked, self-server and redirected HTTP requests', async () => {
    const root = await mkdtemp(join(tmpdir(), 'localbridge-process-http-policy-'));
    const manager = await createManager(root);
    try {
      await assert.rejects(manager.requestLocal({
        method: 'GET',
        url: 'http://example.com:80/',
        headers: {},
      }), /loopback/i);
      await assert.rejects(manager.requestLocal({
        method: 'GET',
        url: 'http://127.0.0.1:3000/',
        headers: {},
      }), /invalid or belongs to LocalBridge/i);
      await assert.rejects(manager.requestLocal({
        method: 'GET',
        url: 'http://127.0.0.1:54321/',
        headers: {},
      }), /not detected/i);
      await assert.rejects(manager.requestLocal({
        method: 'GET',
        url: 'http://127.0.0.1:54321/',
        headers: { host: 'attacker.example' },
      }), /loopback|not detected/i);
    } finally {
      await manager.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('does not follow local HTTP redirects', async () => {
    const root = await mkdtemp(join(tmpdir(), 'localbridge-process-http-redirect-'));
    const manager = await createManager(root);
    try {
      const code = [
        'const http=require("node:http");',
        'const server=http.createServer((req,res)=>{res.writeHead(302,{location:"http://127.0.0.1:3000/"});res.end("redirect")});',
        'server.listen(0,"127.0.0.1",()=>console.log("http://127.0.0.1:"+server.address().port));',
      ].join('');
      await manager.start({ command: 'node', args: ['-e', code], cwd: '.' });
      await waitFor(async () => (await manager.listLocalServers()).servers.length === 1);
      const server = (await manager.listLocalServers()).servers[0];
      assert.ok(server);
      await assert.rejects(manager.requestLocal({ method: 'GET', url: server.url, headers: {} }), /redirect/i);
    } finally {
      await manager.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});
