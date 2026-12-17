import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ExtensionApprovalProvider } from '../src/approval-provider.js';
import type { RuntimeLogEvent } from 'mcp-io';

const request = {
  action: 'write_file',
  summary: 'Update src/example.ts',
  paths: ['src/example.ts'],
  undoable: true,
} as const;

describe('VS Code sidebar approval queue', () => {
  it('publishes pending requests and resolves an approval only once', async () => {
    const runtimeEvents: RuntimeLogEvent[] = [];
    const provider = new ExtensionApprovalProvider(60_000, 64, (event) => runtimeEvents.push(event));
    let changeCount = 0;
    const unsubscribe = provider.subscribe(() => { changeCount += 1; });
    try {
      const result = provider.confirm(request);
      const [pending] = provider.getPendingApprovals();
      assert.ok(pending);
      assert.equal(pending.request.action, 'write_file');
      assert.deepEqual(pending.request.paths, ['src/example.ts']);
      assert.ok(pending.expiresAt > pending.createdAt);

      assert.equal(provider.resolve(pending.id, true), true);
      assert.equal(await result, true);
      assert.deepEqual(runtimeEvents.map((event) => event.message), [
        'Permission requested: write_file',
        'Permission granted: write_file',
      ]);
      assert.equal(provider.resolve(pending.id, true), false);
      assert.equal(provider.getPendingApprovals().length, 0);
      assert.equal(changeCount, 2);
    } finally {
      unsubscribe();
      provider.close();
    }
  });

  it('denies all queued operations when the extension closes', async () => {
    const provider = new ExtensionApprovalProvider();
    const first = provider.confirm(request);
    const second = provider.confirm({ ...request, action: 'delete_file' });
    assert.equal(provider.getPendingApprovals().length, 2);

    provider.close();

    assert.equal(await first, false);
    assert.equal(await second, false);
    assert.equal(provider.getPendingApprovals().length, 0);
    assert.equal(await provider.confirm(request), false);
  });

  it('refuses additional work when the pending queue is full', async () => {
    const provider = new ExtensionApprovalProvider(60_000, 1);
    const pendingResult = provider.confirm(request);
    try {
      assert.equal(provider.getPendingApprovals().length, 1);
      assert.equal(await provider.confirm(request), false);
    } finally {
      provider.close();
    }
    assert.equal(await pendingResult, false);
  });
});