import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { LocalApprovalBroker, type ApprovalRequest } from '../../src/core/approval.js';

const request: ApprovalRequest = {
  action: 'write_file',
  summary: 'Update a project file.',
  paths: ['src/example.ts'],
  undoable: true,
  warning: 'This changes the selected workspace.',
};

describe('local approval broker', () => {
  it('requires the process-local CSRF token and resolves one pending decision exactly once', async () => {
    const broker = new LocalApprovalBroker('http://127.0.0.1:3000/__local/approvals', 60_000, false);
    try {
      const result = broker.confirm(request);
      const pending = broker.listPending();
      assert.equal(pending.length, 1);
      const id = pending[0]?.id;
      assert.ok(id);
      assert.equal(broker.resolvePending(id, true, 'incorrect-token'), false);
      assert.equal(broker.resolvePending(id, true, broker.getCsrfToken()), true);
      assert.equal(await result, true);
      assert.equal(broker.resolvePending(id, false, broker.getCsrfToken()), false);
      assert.equal(broker.listPending().length, 0);
    } finally {
      broker.close();
    }
  });

  it('denies approvals when the local owner does not respond before the deadline', async () => {
    const broker = new LocalApprovalBroker('http://127.0.0.1:3000/__local/approvals', 10, false);
    const result = broker.confirm(request);
    assert.equal(await result, false);
    assert.equal(broker.listPending().length, 0);
    broker.close();
  });

  it('denies every queued approval on shutdown', async () => {
    const broker = new LocalApprovalBroker('http://127.0.0.1:3000/__local/approvals', 60_000, false);
    const results = [broker.confirm(request), broker.confirm({ ...request, action: 'delete_file' })];
    assert.equal(broker.listPending().length, 2);
    broker.close();
    assert.deepEqual(await Promise.all(results), [false, false]);
    assert.equal(broker.listPending().length, 0);
  });
});