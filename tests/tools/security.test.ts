import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { createWorkspace } from '../../src/core/workspace.js';
import {
  getDependencyLicenseReport,
  listDependencies,
} from '../../src/tools/dependencies.js';
import {
  debugWorkspaceFailure,
  runSecurityScan,
  runSecuritySecretScan,
} from '../../src/tools/security.js';

describe('Phase 3 dependency, security, and debug tools', () => {
  let root: string;
  let workspace: Awaited<ReturnType<typeof createWorkspace>>;

  function git(...args: string[]): string {
    return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  }

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'axon-security-'));
    await mkdir(join(root, 'src'), { recursive: true });
    await mkdir(join(root, 'node_modules', 'pkg-mit'), { recursive: true });
    await mkdir(join(root, 'node_modules', 'pkg-gpl'), { recursive: true });

    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'sec-sample',
        version: '1.0.0',
        dependencies: {
          'pkg-mit': '^1.0.0',
          'pkg-gpl': '^2.0.0',
        },
        devDependencies: {
          'pkg-missing': '^0.1.0',
        },
      }),
      'utf8',
    );
    await writeFile(
      join(root, 'node_modules', 'pkg-mit', 'package.json'),
      JSON.stringify({ name: 'pkg-mit', version: '1.2.3', license: 'MIT' }),
      'utf8',
    );
    await writeFile(
      join(root, 'node_modules', 'pkg-gpl', 'package.json'),
      JSON.stringify({ name: 'pkg-gpl', version: '2.0.1', license: 'GPL-3.0-only' }),
      'utf8',
    );

    const fakeToken = ['ghp', '_1234567890abcdefghijklmnop'].join('');
    await writeFile(
      join(root, 'src', 'bad.ts'),
      [
        'export const run = (s: string) => eval(s); // API_KEY="super-secret-value-123456"',
        `export const token = "${fakeToken}";`,
        'export const opts = { rejectUnauthorized: false };',
      ].join('\n'),
      'utf8',
    );

    git('init', '--quiet', '-b', 'main');
    git('config', 'user.name', 'axon Test');
    git('config', 'user.email', 'axon-test@example.invalid');
    git('config', 'core.autocrlf', 'false');
    git('add', 'package.json', 'src');
    git('commit', '--quiet', '-m', 'initial');

    workspace = await createWorkspace(root);
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('lists direct dependencies and flags restricted or unknown licenses', async () => {
    const list = await listDependencies(workspace);
    assert.equal(list.totalCount, 3);
    assert.ok(list.dependencies.some((d) => d.name === 'pkg-mit' && d.type === 'prod'));
    assert.ok(list.dependencies.some((d) => d.name === 'pkg-missing' && d.type === 'dev'));

    const report = await getDependencyLicenseReport(workspace);
    assert.equal(report.flaggedCount, 2);
    const mit = report.packages.find((p) => p.name === 'pkg-mit');
    const gpl = report.packages.find((p) => p.name === 'pkg-gpl');
    const missing = report.packages.find((p) => p.name === 'pkg-missing');
    assert.equal(mit?.flagged, false);
    assert.equal(gpl?.flagged, true);
    assert.equal(missing?.license, 'UNKNOWN');
    assert.equal(missing?.flagged, true);
  });

  it('detects static security issues and redacts secret scan matches completely', async () => {
    const sec = await runSecurityScan(workspace, { maxFindings: 50 });
    assert.ok(sec.findings.some((f) => f.ruleId === 'js-eval'));
    assert.ok(sec.findings.some((f) => f.ruleId === 'tls-disabled'));
    const evalFinding = sec.findings.find((f) => f.ruleId === 'js-eval');
    assert.equal(evalFinding?.redactedPreview, '[source preview omitted]');
    assert.doesNotMatch(JSON.stringify(sec.findings), /super-secret-value-123456/);

    const secrets = await runSecuritySecretScan(workspace, { maxFindings: 50 });
    const ghFinding = secrets.findings.find((f) => f.ruleId === 'github-token');
    assert.ok(ghFinding);
    assert.equal(ghFinding.redactedPreview, '[source preview omitted]');
    assert.doesNotMatch(ghFinding.redactedPreview, /1234567890abcdefghijklmnop/);
  });

  it('does not scan files or directories reached through symlinks', async (t) => {
    const outside = await mkdtemp(join(tmpdir(), 'axon-security-outside-'));
    try {
      await writeFile(join(outside, 'outside.ts'), 'eval("outside");\n', 'utf8');
      await mkdir(join(outside, 'nested'), { recursive: true });
      await writeFile(join(outside, 'nested', 'hidden.ts'), 'eval("hidden");\n', 'utf8');
      try {
        await symlink(join(outside, 'outside.ts'), join(root, 'src', 'linked.ts'));
        await symlink(join(outside, 'nested'), join(root, 'src', 'linked-dir'), 'dir');
      } catch {
        t.skip('Symlink creation is unavailable on this platform or account.');
        return;
      }
      const result = await runSecurityScan(workspace, { maxFindings: 50 });
      assert.ok(!result.findings.some((f) => f.path.includes('linked')));
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it('rejects traversal-shaped dependency names in license reports', async () => {
    await mkdir(join(root, 'outside-package'), { recursive: true });
    await writeFile(join(root, 'outside-package', 'package.json'), JSON.stringify({ name: 'outside', license: 'MIT' }), 'utf8');
    await writeFile(join(root, 'package.json'), JSON.stringify({
      name: 'sec-sample',
      dependencies: { '../outside-package': '1.0.0' },
    }), 'utf8');
    const report = await getDependencyLicenseReport(workspace);
    assert.equal(report.packages[0]?.license, 'UNKNOWN');
    assert.equal(report.packages[0]?.flagged, true);
  });

  it('correlates failure diagnostics with git branch, dirty files, and recent commits', async () => {
    await writeFile(join(root, 'src', 'bad.ts'), 'export const x = 1;\n', 'utf8');
    const debug = await debugWorkspaceFailure(workspace, {
      command: 'npm run build',
      exitCode: 2,
      stdout: '',
      stderr: "src/bad.ts:1:1 - error TS2322: Type 'number' is not assignable.\n",
    });
    assert.equal(debug.branch, 'main');
    assert.ok(debug.dirtyFiles.some((f) => f.includes('src/bad.ts')));
    assert.equal(debug.recentCommits[0]?.subject, 'initial');
    assert.ok(debug.likelyCauses.some((c) => c.includes('TypeScript')));
  });
});
