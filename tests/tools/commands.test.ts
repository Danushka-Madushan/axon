import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { ApprovalService, type ApprovalProvider, type ApprovalRequest } from '../../src/core/approval.js';
import { createWorkspace } from '../../src/core/workspace.js';
import { runCommandInputSchema, runWorkspaceCommand, type CommandContext } from '../../src/tools/commands.js';

describe('approved command runner', () => {
  it('runs a direct executable with an argument array and bounded result metadata', async () => {
    const temporaryRoot = await mkdtemp(join(tmpdir(), 'axon-command-'));
    try {
      const workspace = await createWorkspace(temporaryRoot);
      const requests: ApprovalRequest[] = [];
      const provider: ApprovalProvider = {
        confirm: async (request) => {
          requests.push(request);
          return true;
        },
      };
      const context: CommandContext = {
        workspace,
        approval: new ApprovalService({ readOnly: false, provider }),
        enabled: true,
        allowlist: ['node'],
        denylist: ['cmd', 'powershell', 'bash'],
        maximumTimeoutMs: 5_000,
      };

      const output = await runWorkspaceCommand(context, runCommandInputSchema.parse({
        command: 'node',
        args: ['--version'],
        cwd: '.',
      }));
      assert.equal(output.exitCode, 0);
      assert.match(output.stdout, /^v\d+\./);
      assert.equal(output.timedOut, false);
      assert.equal(requests.length, 1);
      assert.match(requests[0]?.summary ?? '', /node/);
      assert.equal(requests[0]?.undoable, false);
    } finally {
      await rm(temporaryRoot, { recursive: true, force: true });
    }
  });

  it('does not run commands when ENABLE_EXEC is disabled', async () => {
    const temporaryRoot = await mkdtemp(join(tmpdir(), 'axon-command-disabled-'));
    try {
      const workspace = await createWorkspace(temporaryRoot);
      let approvals = 0;
      const context: CommandContext = {
        workspace,
        approval: new ApprovalService({ readOnly: false, provider: { confirm: async () => { approvals += 1; return true; } } }),
        enabled: false,
        allowlist: ['node'],
        denylist: [],
        maximumTimeoutMs: 5_000,
      };
      await assert.rejects(runWorkspaceCommand(context, { command: 'node', args: ['--version'], cwd: '.' }), /ENABLE_EXEC=true/);
      assert.equal(approvals, 0);
    } finally {
      await rm(temporaryRoot, { recursive: true, force: true });
    }
  });

  it('rejects shells and executables outside the configured allowlist', async () => {
    const temporaryRoot = await mkdtemp(join(tmpdir(), 'axon-command-policy-'));
    try {
      const workspace = await createWorkspace(temporaryRoot);
      const context: CommandContext = {
        workspace,
        approval: new ApprovalService({ readOnly: false, provider: { confirm: async () => true } }),
        enabled: true,
        allowlist: ['node', 'cmd'],
        denylist: ['cmd', 'powershell', 'bash'],
        maximumTimeoutMs: 5_000,
      };
      await assert.rejects(runWorkspaceCommand(context, { command: 'cmd.exe', args: ['/c', 'echo no'], cwd: '.' }), /Shell script and command-wrapper|not permitted/);
      await assert.rejects(runWorkspaceCommand(context, { command: 'python', args: ['--version'], cwd: '.' }), /not permitted/);
    } finally {
      await rm(temporaryRoot, { recursive: true, force: true });
    }
  });

  it('locks the working directory to an existing directory inside the workspace', async () => {
    const temporaryRoot = await mkdtemp(join(tmpdir(), 'axon-command-cwd-'));
    try {
      const workspaceRoot = join(temporaryRoot, 'workspace');
      await mkdir(workspaceRoot);
      const workspace = await createWorkspace(workspaceRoot);
      const context: CommandContext = {
        workspace,
        approval: new ApprovalService({ readOnly: false, provider: { confirm: async () => true } }),
        enabled: true,
        allowlist: ['node'],
        denylist: [],
        maximumTimeoutMs: 5_000,
      };
      await assert.rejects(runWorkspaceCommand(context, { command: 'node', args: ['--version'], cwd: '..' }), /traversal|outside/i);
      await assert.rejects(runWorkspaceCommand(context, { command: 'node', args: ['--version'], cwd: 'missing' }), /not exist/i);
    } finally {
      await rm(temporaryRoot, { recursive: true, force: true });
    }
  });

  it('scrubs secret environment variables and caps standard output', async () => {
    const temporaryRoot = await mkdtemp(join(tmpdir(), 'axon-command-output-'));
    const previousSecret = process.env['AXON_TEST_SECRET'];
    process.env['AXON_TEST_SECRET'] = 'must-not-propagate';
    try {
      const workspace = await createWorkspace(temporaryRoot);
      const context: CommandContext = {
        workspace,
        approval: new ApprovalService({ readOnly: false, provider: { confirm: async () => true } }),
        enabled: true,
        allowlist: ['node'],
        denylist: [],
        maximumTimeoutMs: 5_000,
      };
      const output = await runWorkspaceCommand(context, {
        command: 'node',
        args: ['-e', "process.stdout.write(JSON.stringify({secret:process.env.AXON_TEST_SECRET||null}));process.stdout.write('x'.repeat(50000))"],
        cwd: '.',
      });
      assert.match(output.stdout, /"secret":null/);
      assert.equal(Buffer.byteLength(output.stdout), 32 * 1024);
      assert.equal(output.stdoutTruncated, true);
    } finally {
      if (previousSecret === undefined) delete process.env['AXON_TEST_SECRET'];
      else process.env['AXON_TEST_SECRET'] = previousSecret;
      await rm(temporaryRoot, { recursive: true, force: true });
    }
  });

  it('terminates a child on timeout and returns a timeout result', async () => {
    const temporaryRoot = await mkdtemp(join(tmpdir(), 'axon-command-timeout-'));
    try {
      const workspace = await createWorkspace(temporaryRoot);
      const context: CommandContext = {
        workspace,
        approval: new ApprovalService({ readOnly: false, provider: { confirm: async () => true } }),
        enabled: true,
        allowlist: ['node'],
        denylist: [],
        maximumTimeoutMs: 1_000,
      };
      const output = await runWorkspaceCommand(context, {
        command: 'node',
        args: ['-e', 'setInterval(() => {}, 1000)'],
        cwd: '.',
        timeoutMs: 1_000,
      });
      assert.equal(output.timedOut, true);
      assert.notEqual(output.exitCode, 0);
    } finally {
      await rm(temporaryRoot, { recursive: true, force: true });
    }
  });

  it('rejects a working-directory replacement while command approval is pending', async () => {
    const temporaryRoot = await mkdtemp(join(tmpdir(), 'axon-command-cwd-race-'));
    try {
      const workspaceRoot = join(temporaryRoot, 'workspace');
      const workDir = join(workspaceRoot, 'work');
      await mkdir(workDir, { recursive: true });
      const workspace = await createWorkspace(workspaceRoot);
      const context: CommandContext = {
        workspace,
        approval: new ApprovalService({
          readOnly: false,
          provider: {
            confirm: async () => {
              await rename(workDir, join(workspaceRoot, 'work-original'));
              await mkdir(workDir);
              return true;
            },
          },
        }),
        enabled: true,
        allowlist: ['node'],
        denylist: [],
        maximumTimeoutMs: 5_000,
      };
      await assert.rejects(
        runWorkspaceCommand(context, { command: 'node', args: ['--version'], cwd: 'work' }),
        /working directory changed while awaiting approval/i,
      );
    } finally {
      await rm(temporaryRoot, { recursive: true, force: true });
    }
  });
});
