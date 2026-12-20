import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ExtensionApprovalProvider, isTurboModeToggleMessage } from '../src/approval-provider.js';
import { ApprovalDeniedError, ApprovalService, approvalFingerprint, type RuntimeLogEvent } from 'mcp-io';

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

  it('keeps the existing queue intact when Turbo Mode is enabled at capacity', async () => {
    const provider = new ExtensionApprovalProvider(60_000, 1);
    const pending = provider.confirm(request);
    try {
      const [existing] = provider.getPendingApprovals();
      assert.ok(existing);
      assert.equal(provider.setTurboMode(true), true);
      assert.equal(await provider.confirm({ ...request, action: 'delete_file' }), true);
      assert.equal(provider.getPendingApprovals().length, 1);
      assert.equal(provider.getPendingApprovals()[0]?.id, existing.id);
      assert.equal(provider.setTurboMode(false), false);
      assert.equal(await provider.confirm({ ...request, action: 'create_file' }), false);
      assert.equal(provider.getPendingApprovals().length, 1);
      assert.equal(provider.resolve(existing.id, false), true);
      assert.equal(await pending, false);
    } finally {
      provider.close();
    }
  });

  it('expires an ordinary pending approval even if Turbo Mode is enabled later', async () => {
    const provider = new ExtensionApprovalProvider(10, 64);
    const pending = provider.confirm(request);
    try {
      assert.equal(provider.getPendingApprovals().length, 1);
      assert.equal(provider.setTurboMode(true), true);
      assert.equal(await pending, false);
      assert.equal(provider.getPendingApprovals().length, 0);
      assert.equal(await provider.confirm({ ...request, action: 'create_file' }), true);
    } finally {
      provider.close();
    }
  });

  it('defaults Turbo Mode off and auto-approves only eligible new requests when enabled', async () => {
    const runtimeEvents: RuntimeLogEvent[] = [];
    const provider = new ExtensionApprovalProvider(60_000, 64, (event) => runtimeEvents.push(event));
    try {
      assert.equal(provider.isTurboModeEnabled(), false);

      const preExisting = provider.confirm({
        action: 'delete_file',
        summary: 'Delete secret-looking-path.txt',
        paths: ['secret-looking-path.txt'],
        undoable: false,
      });
      assert.equal(provider.getPendingApprovals().length, 1);

      assert.equal(provider.setTurboMode(true), true);
      assert.equal(provider.isTurboModeEnabled(), true);
      // Existing pending approval must NOT be auto-resolved when Turbo Mode turns on.
      assert.equal(provider.getPendingApprovals().length, 1);

      // New eligible request is auto-approved without entering the queue.
      const approved = await provider.confirm({
        action: 'write_file',
        summary: 'Contains sensitive payload token=super-secret',
        paths: ['src/secret.ts'],
        undoable: true,
      });
      assert.equal(approved, true);
      assert.equal(provider.getPendingApprovals().length, 1);

      // OAuth authorization and unknown future actions remain manual by default.
      const oauthPromise = provider.confirm({
        action: 'oauth_authorize',
        summary: 'New client wants to connect.',
        paths: ['client.example.com'],
        undoable: true,
      });
      assert.equal(provider.getPendingApprovals().length, 2);
      const unknownPromise = provider.confirm({
        action: 'future_sensitive_operation',
        summary: 'A future operation not yet reviewed for Turbo Mode.',
        paths: [],
        undoable: false,
      });
      assert.equal(provider.getPendingApprovals().length, 3);

      // Disabling immediately restores manual approval prompts for new requests.
      assert.equal(provider.setTurboMode(false), false);
      const afterDisable = provider.confirm(request);
      assert.equal(provider.getPendingApprovals().length, 4);

      // Verify runtime logs never leak payloads, paths, or secrets.
      const logMessages = runtimeEvents.map((event) => event.message);
      assert.ok(logMessages.includes('Turbo Mode enabled.'));
      assert.ok(logMessages.includes('Turbo Mode auto-approved: write_file'));
      assert.ok(logMessages.includes('Turbo Mode disabled.'));
      assert.equal(logMessages.some((msg) => msg.includes('super-secret') || msg.includes('secret.ts')), false);

      // Resolve remaining pending requests cleanly.
      const [first, second, third, fourth] = provider.getPendingApprovals();
      assert.ok(first && second && third && fourth);
      provider.resolve(first.id, false);
      provider.resolve(second.id, false);
      provider.resolve(third.id, false);
      provider.resolve(fourth.id, false);
      assert.equal(await preExisting, false);
      assert.equal(await oauthPromise, false);
      assert.equal(await unknownPromise, false);
      assert.equal(await afterDisable, false);
    } finally {
      provider.close();
    }
  });

  it('resets Turbo Mode to off on close and cannot be re-enabled after close', async () => {
    const provider = new ExtensionApprovalProvider();
    assert.equal(provider.setTurboMode(true), true);
    provider.close();
    assert.equal(provider.isTurboModeEnabled(), false);
    assert.equal(provider.setTurboMode(true), false);
    assert.equal(await provider.confirm(request), false);
  });

  it('keeps readOnly enforcement and single-use fingerprint grants active with Turbo Mode on', async () => {
    const provider = new ExtensionApprovalProvider();
    provider.setTurboMode(true);
    try {
      const readOnlyService = new ApprovalService({ readOnly: true, provider });
      await assert.rejects(
        readOnlyService.request(request, approvalFingerprint({ action: 'write_file' })),
        ApprovalDeniedError,
      );

      const writableService = new ApprovalService({ readOnly: false, provider });
      const fingerprint = approvalFingerprint({ action: 'write_file', path: 'src/example.ts' });
      const grant = await writableService.request(request, fingerprint);
      assert.throws(() => grant.consume('wrong-fingerprint'), ApprovalDeniedError);
      grant.consume(fingerprint);
      assert.throws(() => grant.consume(fingerprint), ApprovalDeniedError);
    } finally {
      provider.close();
    }
  });

  it('validates untrusted setTurboMode webview messages strictly', () => {
    assert.equal(isTurboModeToggleMessage({ type: 'setTurboMode', enabled: true }), true);
    assert.equal(isTurboModeToggleMessage({ type: 'setTurboMode', enabled: false }), true);

    assert.equal(isTurboModeToggleMessage(null), false);
    assert.equal(isTurboModeToggleMessage(undefined), false);
    assert.equal(isTurboModeToggleMessage('setTurboMode'), false);
    assert.equal(isTurboModeToggleMessage([]), false);
    assert.equal(isTurboModeToggleMessage({}), false);
    assert.equal(isTurboModeToggleMessage({ type: 'setTurboMode' }), false);
    assert.equal(isTurboModeToggleMessage({ type: 'setTurboMode', enabled: 'true' }), false);
    assert.equal(isTurboModeToggleMessage({ type: 'setTurboMode', enabled: 1 }), false);
    assert.equal(isTurboModeToggleMessage({ type: 'setTurboMode', enabled: null }), false);
    assert.equal(isTurboModeToggleMessage({ type: 'setTurboMode', enabled: true, extra: 'ignored?' }), false);
    assert.equal(isTurboModeToggleMessage({ type: 'other', enabled: true }), false);
  });

  it('supports repeated enable/disable cycles without changing pending approvals', async () => {
    const provider = new ExtensionApprovalProvider(60_000, 64);
    try {
      const pending = provider.confirm(request);
      const [snapshot] = provider.getPendingApprovals();
      assert.ok(snapshot);

      assert.equal(provider.setTurboMode(true), true);
      assert.equal(await provider.confirm(request), true);
      assert.equal(provider.setTurboMode(false), false);
      assert.equal(provider.getPendingApprovals().length, 1);

      assert.equal(provider.setTurboMode(true), true);
      assert.equal(await provider.confirm(request), true);
      assert.equal(provider.setTurboMode(false), false);
      assert.equal(provider.getPendingApprovals().length, 1);

      assert.equal(provider.resolve(snapshot.id, true), true);
      assert.equal(await pending, true);
    } finally {
      provider.close();
    }
  });

  it('auto-approves every reviewed Turbo action and no unreviewed action by default', async () => {
    const provider = new ExtensionApprovalProvider();
    const actions = [
      'write_file', 'edit_file', 'create_file', 'create_directory', 'delete_file',
      'delete_directory', 'move_path', 'undo_edit', 'apply_patch', 'run_command',
      'start_process', 'send_process_input', 'stop_process', 'http_request', 'update_project_context',
    ];
    provider.setTurboMode(true);
    try {
      for (const action of actions) {
        assert.equal(await provider.confirm({ ...request, action }), true, `${action} should be Turbo-eligible`);
      }
      assert.equal(provider.getPendingApprovals().length, 0);

      const oauth = provider.confirm({ ...request, action: 'oauth_authorize' });
      const unknown = provider.confirm({ ...request, action: 'future_action' });
      assert.equal(provider.getPendingApprovals().length, 2);
      provider.close();
      assert.equal(await oauth, false);
      assert.equal(await unknown, false);
    } finally {
      provider.close();
    }
  });
});