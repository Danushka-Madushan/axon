import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { cleanupStartupResources } from '../src/tunnel/startup-cleanup.js';

describe('startup rollback cleanup', () => {
  it('cleans every acquired resource in reverse acquisition order', async () => {
    const order: string[] = [];
    const errors: string[] = [];
    await cleanupStartupResources([
      { label: 'approval', run: () => { order.push('approval'); } },
      { label: 'tunnel', run: () => { order.push('tunnel'); } },
      { label: 'http app', run: () => { order.push('http app'); } },
      { label: 'listener', run: () => { order.push('listener'); } },
    ], (label) => errors.push(label));
    assert.deepEqual(order, ['approval', 'tunnel', 'http app', 'listener']);
    assert.deepEqual(errors, []);
  });

  it('continues cleanup after failures and reports each failed cleanup step', async () => {
    const order: string[] = [];
    const errors: string[] = [];
    await cleanupStartupResources([
      { label: 'tunnel', run: async () => { order.push('tunnel'); throw new Error('tunnel stop failed'); } },
      { label: 'http app', run: () => { order.push('http app'); throw new Error('app close failed'); } },
      { label: 'listener', run: () => { order.push('listener'); } },
    ], (label, error) => errors.push(`${label}: ${error instanceof Error ? error.message : String(error)}`));
    assert.deepEqual(order, ['tunnel', 'http app', 'listener']);
    assert.deepEqual(errors, ['tunnel: tunnel stop failed', 'http app: app close failed']);
  });

  it('supports a startup failure before any resource is acquired', async () => {
    let cleanupCalled = false;
    await cleanupStartupResources([], () => { cleanupCalled = true; });
    assert.equal(cleanupCalled, false);
  });
});