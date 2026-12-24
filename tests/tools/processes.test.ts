import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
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
  onApproval?: (request: ApprovalRequest) => Promise<void>;
  serverPort?: number;
} = {}): Promise<ProcessManager> {
  const requests = options.approvalRequests;
  const provider: ApprovalProvider = {
    confirm: async (request) => {
      requests?.push(request);
      await options.onApproval?.(request);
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
    const root = await mkdtemp(join(tmpdir(), 'axon-process-start-'));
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
    const root = await mkdtemp(join(tmpdir(), 'axon-process-disabled-'));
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
    const root = await mkdtemp(join(tmpdir(), 'axon-process-stdin-'));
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
    const root = await mkdtemp(join(tmpdir(), 'axon-process-stop-'));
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
    const root = await mkdtemp(join(tmpdir(), 'axon-process-output-'));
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
    const root = await mkdtemp(join(tmpdir(), 'axon-process-cap-'));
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
    const root = await mkdtemp(join(tmpdir(), 'axon-process-http-'));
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

  it('recognizes a development server owned by a child of a managed npm process', async () => {
    const root = await mkdtemp(join(tmpdir(), 'axon-process-child-server-'));
    const manager = await createManager(root);
    try {
      const serverCode = [
        'const http=require("node:http");',
        'const server=http.createServer((_req,res)=>res.end("child server"));',
        'server.listen(0,"127.0.0.1",()=>console.log("http://127.0.0.1:"+server.address().port));',
      ].join('');
      await writeFile(join(root, 'server.cjs'), serverCode, 'utf8');
      await writeFile(join(root, 'package.json'), JSON.stringify({ scripts: { start: 'node server.cjs' } }), 'utf8');

      const started = await manager.start({ command: 'npm', args: ['run', 'start'], cwd: '.' });
      // Windows may need several seconds for the first CIM process-table query
      // to initialize. Keep the test bounded while allowing that cold-start cost.
      await waitFor(async () => (await manager.listLocalServers()).servers.length === 1, 30_000);
      const servers = await manager.listLocalServers();
      assert.equal(servers.servers.length, 1);
      assert.equal(servers.servers[0]?.processId, started.processId);

      const response = await manager.requestLocal({ method: 'GET', url: servers.servers[0]!.url, headers: {} });
      assert.equal(response.body, 'child server');
    } finally {
      await manager.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('blocks off-loopback, untracked, self-server and redirected HTTP requests', async () => {
    const root = await mkdtemp(join(tmpdir(), 'axon-process-http-policy-'));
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
      }), /invalid or belongs to axon/i);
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

  it('revalidates the managed server after approval before sending an HTTP request', async () => {
    const root = await mkdtemp(join(tmpdir(), 'axon-process-http-rebind-'));
    let manager: ProcessManager | undefined;
    let managedProcessId: string | undefined;
    let targetPort: number | undefined;
    let replacementHits = 0;
    const replacement = createServer((_request, response) => {
      replacementHits += 1;
      response.end('unmanaged service');
    });
    const listening = new Promise<void>((resolvePromise, reject) => {
      replacement.once('error', reject);
      replacement.once('listening', resolvePromise);
    });
    manager = await createManager(root, {
      onApproval: async (request) => {
        if (request.action !== 'http_request') return;
        assert.ok(managedProcessId);
        assert.ok(targetPort);
        await manager?.sendInput({ processId: managedProcessId, input: 'close\n' });
        await waitFor(() => manager?.getOutput(managedProcessId ?? '').stdout.includes('server-closed') ?? false);
        assert.equal(manager?.getOutput(managedProcessId).status, 'running', 'the managed launcher intentionally remains alive');
        replacement.listen(targetPort, '127.0.0.1');
        await listening;
      },
    });

    try {
      const code = [
        'const http=require("node:http");',
        'const server=http.createServer((_req,res)=>res.end("managed service"));',
        'process.stdin.setEncoding("utf8");',
        'process.stdin.on("data",value=>{if(value.trim()==="close")server.close(()=>console.log("server-closed"));else if(value.trim()==="exit")process.exit(0)});',
        'server.listen(0,"127.0.0.1",()=>console.log("http://127.0.0.1:"+server.address().port));',
      ].join('');
      const started = await manager.start({ command: 'node', args: ['-e', code], cwd: '.' });
      managedProcessId = started.processId;
      await waitFor(async () => (await manager?.listLocalServers())?.servers.length === 1);
      const announced = (await manager.listLocalServers()).servers[0];
      assert.ok(announced);
      targetPort = announced.port;

      await assert.rejects(
        manager.requestLocal({ method: 'GET', url: announced.url, headers: {} }),
        /stopped or changed while HTTP approval was pending/i,
      );
      assert.equal(replacementHits, 0, 'the replacement service must not receive the approved request');
      await manager.sendInput({ processId: started.processId, input: 'exit\n' });
      await waitFor(() => manager?.getOutput(started.processId).status !== 'running');
    } finally {
      await manager.close();
      if (replacement.listening) {
        await new Promise<void>((resolvePromise) => replacement.close(() => resolvePromise()));
      }
      await rm(root, { recursive: true, force: true });
    }
  });

  it('does not follow local HTTP redirects', async () => {
    const root = await mkdtemp(join(tmpdir(), 'axon-process-http-redirect-'));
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
