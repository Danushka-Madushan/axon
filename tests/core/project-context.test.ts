import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { ApprovalService, type ApprovalProvider, type ApprovalRequest } from '../../src/core/approval.js';
import { createWorkspace } from '../../src/core/workspace.js';
import { ProjectContextStore } from '../../src/core/project-context.js';

async function fixture(prefix = 'localbridge-context-') {
  const temporaryRoot = await mkdtemp(join(tmpdir(), prefix));
  const workspaceRoot = join(temporaryRoot, 'workspace');
  const stateDirectory = join(temporaryRoot, 'state');
  await mkdir(workspaceRoot);
  const workspace = await createWorkspace(workspaceRoot);
  return { temporaryRoot, workspace, stateDirectory };
}

function createStore(
  workspaceRoot: string,
  stateDirectory: string,
  options: {
    requests?: ApprovalRequest[];
    provider?: ApprovalProvider;
    readOnly?: boolean;
  } = {},
): ProjectContextStore {
  const provider = options.provider ?? {
    confirm: async (request: ApprovalRequest) => {
      options.requests?.push(request);
      return true;
    },
  };
  return new ProjectContextStore(
    join(stateDirectory, 'project-context'),
    workspaceRoot,
    new ApprovalService({ readOnly: options.readOnly ?? false, provider }),
  );
}

describe('shared project context', () => {
  it('starts empty, requires the current hash, asks for local approval and persists outside the workspace', async () => {
    const data = await fixture();
    const requests: ApprovalRequest[] = [];
    try {
      const store = createStore(data.workspace.root, data.stateDirectory, { requests });
      const empty = await store.get();
      assert.equal(empty.content, '');
      assert.equal(empty.bytes, 0);
      assert.equal(empty.updatedAt, null);

      const updated = await store.update({
        content: '# Project notes\nUse TypeScript and Hono.\n',
        expectedHash: empty.sha256,
      });
      assert.equal(updated.content, '# Project notes\nUse TypeScript and Hono.\n');
      assert.equal(updated.bytes, Buffer.byteLength(updated.content));
      assert.ok(updated.updatedAt);
      assert.equal(requests.length, 1);
      assert.equal(requests[0]?.action, 'update_project_context');
      assert.match(requests[0]?.summary ?? '', /Exact new context/);
      assert.match(requests[0]?.summary ?? '', /Use TypeScript and Hono/);
      assert.equal(requests[0]?.undoable, false);

      const reloaded = await createStore(data.workspace.root, data.stateDirectory).get();
      assert.equal(reloaded.content, updated.content);
      assert.equal(reloaded.sha256, updated.sha256);

      const storedDirectory = join(data.stateDirectory, 'project-context');
      const storedFiles = await readdir(storedDirectory);
      assert.equal(storedFiles.length, 1);
      assert.ok(!storedDirectory.startsWith(data.workspace.root));
    } finally {
      await rm(data.temporaryRoot, { recursive: true, force: true });
    }
  });

  it('rejects stale hashes before asking for approval', async () => {
    const data = await fixture();
    const requests: ApprovalRequest[] = [];
    try {
      const store = createStore(data.workspace.root, data.stateDirectory, { requests });
      const current = await store.get();
      await store.update({ content: 'first version', expectedHash: current.sha256 });
      const approvalCount = requests.length;

      await assert.rejects(
        store.update({ content: 'stale version', expectedHash: current.sha256 }),
        /changed since it was read/i,
      );
      assert.equal(requests.length, approvalCount);
      assert.equal((await store.get()).content, 'first version');
    } finally {
      await rm(data.temporaryRoot, { recursive: true, force: true });
    }
  });

  it('re-checks the context after approval to prevent concurrent stale overwrites', async () => {
    const data = await fixture();
    let releaseFirst: (() => void) | undefined;
    let markFirstStarted: (() => void) | undefined;
    const firstStarted = new Promise<void>((resolvePromise) => { markFirstStarted = resolvePromise; });
    const provider: ApprovalProvider = {
      confirm: async (request) => {
        if (request.summary.includes('first concurrent version')) {
          markFirstStarted?.();
          return new Promise<boolean>((resolvePromise) => { releaseFirst = () => resolvePromise(true); });
        }
        return true;
      },
    };
    try {
      const store = createStore(data.workspace.root, data.stateDirectory, { provider });
      const current = await store.get();
      const first = store.update({
        content: 'first concurrent version',
        expectedHash: current.sha256,
      });
      await firstStarted;

      const second = await store.update({
        content: 'second concurrent version',
        expectedHash: current.sha256,
      });
      assert.equal(second.content, 'second concurrent version');
      releaseFirst?.();
      await assert.rejects(first, /changed while approval was pending/i);
      assert.equal((await store.get()).content, 'second concurrent version');
    } finally {
      releaseFirst?.();
      await rm(data.temporaryRoot, { recursive: true, force: true });
    }
  });

  it('does not persist an update approved after the context service shuts down', async () => {
    const data = await fixture();
    let releaseApproval: (() => void) | undefined;
    let markApprovalStarted: (() => void) | undefined;
    const approvalStarted = new Promise<void>((resolvePromise) => { markApprovalStarted = resolvePromise; });
    const provider: ApprovalProvider = {
      confirm: async () => {
        markApprovalStarted?.();
        return new Promise<boolean>((resolvePromise) => { releaseApproval = () => resolvePromise(true); });
      },
    };
    try {
      const store = createStore(data.workspace.root, data.stateDirectory, { provider });
      const current = await store.get();
      const pending = store.update({
        content: 'must not persist after shutdown',
        expectedHash: current.sha256,
      });
      await approvalStarted;
      store.close();
      releaseApproval?.();
      await assert.rejects(pending, /shutting down/i);
      assert.equal((await store.get()).content, '');
    } finally {
      releaseApproval?.();
      await rm(data.temporaryRoot, { recursive: true, force: true });
    }
  });

  it('rejects obvious credentials and private key material without requesting approval', async () => {
    const data = await fixture();
    const requests: ApprovalRequest[] = [];
    try {
      const store = createStore(data.workspace.root, data.stateDirectory, { requests });
      const empty = await store.get();
      const dangerousValues = [
        'OPENAI_API_KEY=super-secret-api-key-value',
        'stripe = sk_test_1234567890abcdefghijkl',
        'Authorization: Bearer abcdefghijklmnopqrstuvwxyz123456',
        '-----BEGIN OPENSSH PRIVATE KEY-----',
        'DATABASE_URL=postgres://app:correct-horse-battery@db.example/app',
      ];
      for (const content of dangerousValues) {
        await assert.rejects(
          store.update({ content, expectedHash: empty.sha256 }),
          /appears to contain/i,
        );
      }
      assert.equal(requests.length, 0);
      assert.equal((await store.get()).content, '');
    } finally {
      await rm(data.temporaryRoot, { recursive: true, force: true });
    }
  });

  it('enforces the 32 KiB byte limit and rejects NUL characters', async () => {
    const data = await fixture();
    try {
      const store = createStore(data.workspace.root, data.stateDirectory);
      const current = await store.get();
      await assert.rejects(
        store.update({ content: 'é'.repeat(16_500), expectedHash: current.sha256 }),
        /32,768-byte limit/i,
      );
      await assert.rejects(
        store.update({ content: 'before\0after', expectedHash: current.sha256 }),
        /NUL/i,
      );
    } finally {
      await rm(data.temporaryRoot, { recursive: true, force: true });
    }
  });

  it('reads legacy UTF-16LE project-context JSON written by Windows tools', async () => {
    const data = await fixture();
    try {
      const directory = join(data.stateDirectory, 'project-context');
      await mkdir(directory, { recursive: true });
      const key = createHash('sha256').update(data.workspace.root).digest('hex').slice(0, 32);
      const filePath = join(directory, `${key}.json`);
      const serialized = JSON.stringify({
        version: 1,
        workspaceRoot: data.workspace.root,
        updatedAt: null,
        content: 'Legacy Windows project notes',
      });
      await writeFile(filePath, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(serialized, 'utf16le')]));

      const output = await createStore(data.workspace.root, data.stateDirectory).get();
      assert.equal(output.content, 'Legacy Windows project notes');
      assert.equal(output.bytes, Buffer.byteLength(output.content, 'utf8'));
    } finally {
      await rm(data.temporaryRoot, { recursive: true, force: true });
    }
  });

  it('reports corrupt NUL-filled state without changing or deleting the original file', async () => {
    const data = await fixture();
    try {
      const directory = join(data.stateDirectory, 'project-context');
      await mkdir(directory, { recursive: true });
      const key = createHash('sha256').update(data.workspace.root).digest('hex').slice(0, 32);
      const filePath = join(directory, `${key}.json`);
      const corruptBytes = Buffer.alloc(32);
      await writeFile(filePath, corruptBytes, { mode: 0o600 });

      await assert.rejects(
        createStore(data.workspace.root, data.stateDirectory).get(),
        /contains NUL bytes or an unsupported encoding/i,
      );
      assert.deepEqual(await readFile(filePath), corruptBytes);
    } finally {
      await rm(data.temporaryRoot, { recursive: true, force: true });
    }
  });

  it('keeps project contexts isolated between different workspace roots', async () => {
    const data = await fixture();
    const secondRoot = join(data.temporaryRoot, 'second-workspace');
    await mkdir(secondRoot);
    const secondWorkspace = await createWorkspace(secondRoot);
    try {
      const first = createStore(data.workspace.root, data.stateDirectory);
      const second = createStore(secondWorkspace.root, data.stateDirectory);
      const initial = await first.get();
      await first.update({ content: 'Only for workspace one', expectedHash: initial.sha256 });
      assert.equal((await second.get()).content, '');
      assert.equal((await first.get()).content, 'Only for workspace one');
    } finally {
      await rm(data.temporaryRoot, { recursive: true, force: true });
    }
  });

  it('does not allow update when the approval service is read-only', async () => {
    const data = await fixture();
    try {
      const store = createStore(data.workspace.root, data.stateDirectory, { readOnly: true });
      const current = await store.get();
      await assert.rejects(
        store.update({ content: 'not allowed', expectedHash: current.sha256 }),
        /read-only mode/i,
      );
      assert.equal((await store.get()).content, '');
    } finally {
      await rm(data.temporaryRoot, { recursive: true, force: true });
    }
  });

  it('returns the same hash for the same content and skips a no-op update approval', async () => {
    const data = await fixture();
    const requests: ApprovalRequest[] = [];
    try {
      const store = createStore(data.workspace.root, data.stateDirectory, { requests });
      const initial = await store.get();
      const first = await store.update({ content: 'stable notes', expectedHash: initial.sha256 });
      const noOp = await store.update({ content: 'stable notes', expectedHash: first.sha256 });
      assert.equal(noOp.sha256, first.sha256);
      assert.equal(requests.length, 1);
    } finally {
      await rm(data.temporaryRoot, { recursive: true, force: true });
    }
  });
});
