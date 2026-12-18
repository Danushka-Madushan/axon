import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { McpServer } from '@modelcontextprotocol/server';
import { AuditLog, attachToolAudit, auditPathsFromInput } from '../../src/core/audit.js';
import { emitRuntimeLog, type RuntimeLogEvent } from '../../src/core/runtime-log.js';

describe('external audit log', () => {
  it('records bounded audit events without storing bearer tokens or file contents', async () => {
    const temporaryRoot = await mkdtemp(join(tmpdir(), 'mcp-io-audit-'));
    try {
      const audit = new AuditLog(temporaryRoot);
      await audit.record({
        category: 'tool',
        action: 'read_file',
        outcome: 'success',
        durationMs: 15.4,
        paths: ['src/index.ts'],
        detail: 'Authorization: Bearer super-secret-token; token=another-secret',
      });
      const content = await readFile(join(temporaryRoot, 'audit.jsonl'), 'utf8');
      const record = JSON.parse(content) as Record<string, unknown>;

      assert.equal(record['category'], 'tool');
      assert.equal(record['action'], 'read_file');
      assert.equal(record['outcome'], 'success');
      assert.equal(record['durationMs'], 15);
      assert.deepEqual(record['paths'], ['src/index.ts']);
      assert.equal(content.includes('super-secret-token'), false);
      assert.equal(content.includes('another-secret'), false);
    } finally {
      await rm(temporaryRoot, { recursive: true, force: true });
    }
  });

  it('serializes concurrent records into complete JSON lines', async () => {
    const temporaryRoot = await mkdtemp(join(tmpdir(), 'mcp-io-audit-queue-'));
    try {
      const audit = new AuditLog(temporaryRoot);
      await Promise.all(Array.from({ length: 40 }, (_, index) => audit.record({
        category: 'tool',
        action: `tool_${index}`,
        outcome: 'success',
      })));
      const lines = (await readFile(join(temporaryRoot, 'audit.jsonl'), 'utf8')).trim().split('\n');
      assert.equal(lines.length, 40);
      assert.equal(new Set(lines.map((line) => (JSON.parse(line) as Record<string, unknown>)['action'])).size, 40);
    } finally {
      await rm(temporaryRoot, { recursive: true, force: true });
    }
  });

  it('rejects an audit log path that is a symbolic link', async () => {
    const temporaryRoot = await mkdtemp(join(tmpdir(), 'mcp-io-audit-link-'));
    const auditDirectory = join(temporaryRoot, 'state');
    const targetDirectory = join(temporaryRoot, 'outside-state');
    try {
      const { mkdir, symlink } = await import('node:fs/promises');
      await mkdir(targetDirectory);
      await symlink(targetDirectory, auditDirectory, 'junction');
      const audit = new AuditLog(auditDirectory);
      await assert.rejects(audit.record({ category: 'server', action: 'test', outcome: 'success' }));
    } finally {
      await rm(temporaryRoot, { recursive: true, force: true });
    }
  });

  it('extracts only path-like metadata from tool input', () => {
    assert.deepEqual(auditPathsFromInput({
      path: 'src/file.ts',
      source: 'src/old.ts',
      destination: 'src/new.ts',
      cwd: 'src',
      content: 'do not log me',
      args: ['secret command arguments'],
    }), ['src/file.ts', 'src/old.ts', 'src/new.ts', 'src']);
    assert.deepEqual(auditPathsFromInput('not an object'), []);
  });

  it('redacts credentials and strips control characters from runtime messages', () => {
    const events: RuntimeLogEvent[] = [];
    emitRuntimeLog((event) => events.push(event), {
      level: 'info',
      source: 'auth',
      message: 'Authorization: Bearer super-secret-token token=another-secret\nnext line',
    });
    assert.equal(events.length, 1);
    assert.equal(events[0]?.message.includes('super-secret-token'), false);
    assert.equal(events[0]?.message.includes('another-secret'), false);
    assert.equal(events[0]?.message.includes('\n'), false);
    assert.match(events[0]?.message ?? '', /Bearer \[REDACTED\]/);
  });

  it('wraps MCP tool handlers and records outcomes and command exit codes without arguments', async () => {
    const temporaryRoot = await mkdtemp(join(tmpdir(), 'mcp-io-audit-tools-'));
    try {
      const audit = new AuditLog(temporaryRoot);
      const runtimeEvents: RuntimeLogEvent[] = [];
      let registered: ((...args: unknown[]) => Promise<unknown>) | undefined;
      const fakeServer = {
        registerTool: (...args: unknown[]) => {
          const handler = args[2];
          if (typeof handler === 'function') {
            registered = handler as (...handlerArgs: unknown[]) => Promise<unknown>;
          }
        },
      } as unknown as McpServer;
      attachToolAudit(fakeServer, audit, (event) => runtimeEvents.push(event));
      const register = fakeServer as unknown as { registerTool: (...args: unknown[]) => unknown };
      register.registerTool('run_command', {}, async () => ({
        structuredContent: { exitCode: 7 },
        content: [{ type: 'text', text: 'stdout is not copied to the audit file' }],
      }));
      assert.ok(registered);
      await registered({ cwd: 'src', args: ['password=do-not-log'] });

      const content = await readFile(join(temporaryRoot, 'audit.jsonl'), 'utf8');
      const record = JSON.parse(content) as Record<string, unknown>;
      assert.equal(record['action'], 'run_command');
      assert.equal(record['exitCode'], 7);
      assert.deepEqual(record['paths'], ['src']);
      assert.equal(content.includes('do-not-log'), false);
      assert.equal(content.includes('stdout is not copied'), false);
      assert.equal(runtimeEvents[0]?.message, 'MCP tool invoked: run_command');
      assert.match(runtimeEvents[1]?.message ?? '', /^MCP tool success: run_command \(\d+ms\)$/);
    } finally {
      await rm(temporaryRoot, { recursive: true, force: true });
    }
  });
});