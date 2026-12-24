import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { createWorkspace } from '../../src/core/workspace.js';
import {
  detectProjectTooling,
  estimateProjectChangeImpact,
  findProjectCallers,
  findProjectImplementations,
  getProjectConfigSummary,
  getProjectDependencyGraph,
  getProjectEntryPoints,
  getProjectMap,
  listProjectScripts,
  searchProjectSymbols,
} from '../../src/tools/project-intel.js';
import { analyzeProjectFailure, verifyWorkspaceChanges } from '../../src/tools/project-runner.js';
import {
  prepareWorkspaceCommit,
  reviewWorkspaceChanges,
} from '../../src/tools/workspace-workflows.js';

describe('Phase 2 project intelligence and workflows', () => {
  let root: string;
  let workspace: Awaited<ReturnType<typeof createWorkspace>>;

  function git(...args: string[]): string {
    return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  }

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'axon-project-intel-'));
    await mkdir(join(root, 'src'), { recursive: true });
    await mkdir(join(root, 'tests'), { recursive: true });
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'sample-app',
        version: '1.0.0',
        main: './dist/index.js',
        scripts: {
          build: 'tsc -p tsconfig.build.json',
          typecheck: 'tsc --noEmit',
          lint: 'oxlint src',
          test: 'node --test',
        },
        dependencies: { hono: '^4.0.0' },
        devDependencies: { typescript: '^5.0.0', oxlint: '^1.0.0' },
      }),
      'utf8',
    );
    await writeFile(join(root, 'tsconfig.json'), '{"compilerOptions":{"strict":true}}\n', 'utf8');
    await writeFile(
      join(root, 'src', 'helper.ts'),
      'export interface Worker { run(): void; }\nexport function computeTotal(a: number, b: number) { return a + b; }\n',
      'utf8',
    );
    await writeFile(
      join(root, 'src', 'index.ts'),
      "import { Hono } from 'hono';\nimport { computeTotal, type Worker } from './helper.js';\nexport class AppWorker implements Worker { run() { return computeTotal(1, 2); } }\nexport const app = new Hono();\n",
      'utf8',
    );
    await writeFile(
      join(root, 'tests', 'helper.test.ts'),
      "import { computeTotal } from '../src/helper.js';\ncomputeTotal(2, 3);\n",
      'utf8',
    );
    await writeFile(join(root, '.env'), 'API_KEY=do-not-expose\n', 'utf8');

    git('init', '--quiet', '-b', 'main');
    git('config', 'user.name', 'axon Test');
    git('config', 'user.email', 'axon-test@example.invalid');
    git('config', 'core.autocrlf', 'false');
    git('add', 'package.json', 'tsconfig.json', 'src', 'tests');
    git('commit', '--quiet', '-m', 'init');

    workspace = await createWorkspace(root);
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('builds a bounded project map without exposing sensitive files', async () => {
    const map = await getProjectMap(workspace, { maxDepth: 3, maxEntries: 50 });
    assert.ok(map.keyFiles.includes('package.json'));
    assert.ok(map.directories.some((d) => d.path === 'src'));
    assert.ok(!map.keyFiles.includes('.env'));
  });

  it('excludes symlinked files and directories from workspace scanning', async (t) => {
    const outside = await mkdtemp(join(tmpdir(), 'axon-project-intel-outside-'));
    try {
      await writeFile(join(outside, 'linked.ts'), 'export function externalFileSecret() {}\n', 'utf8');
      await mkdir(join(outside, 'linked-dir'), { recursive: true });
      await writeFile(join(outside, 'linked-dir', 'nested.ts'), 'export function externalDirSecret() {}\n', 'utf8');
      try {
        await symlink(join(outside, 'linked.ts'), join(root, 'src', 'linked.ts'));
        await symlink(join(outside, 'linked-dir'), join(root, 'linked-dir'), 'dir');
      } catch {
        t.skip('Symlink creation is not permitted on this platform or account.');
        return;
      }
      const fileMatches = await searchProjectSymbols(workspace, { query: 'externalFileSecret', kind: 'function', language: 'ts', maxResults: 10 });
      const dirMatches = await searchProjectSymbols(workspace, { query: 'externalDirSecret', kind: 'function', language: 'ts', maxResults: 10 });
      assert.equal(fileMatches.symbols.length, 0);
      assert.equal(dirMatches.symbols.length, 0);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it('extracts dependency graph, symbols, callers, implementations, and entry points', async () => {
    const graph = await getProjectDependencyGraph(workspace, { maxFiles: 100 });
    assert.equal(graph.analysisMode, 'static-heuristic');
    assert.ok(graph.externalPackages.includes('hono'));
    assert.ok(graph.internalEdges.some((e) => e.from === 'src/index.ts' && e.to === './helper.js'));

    const symbols = await searchProjectSymbols(workspace, { query: 'compute', kind: 'function', language: 'ts', maxResults: 20 });
    assert.equal(symbols.symbols[0]?.name, 'computeTotal');

    const callers = await findProjectCallers(workspace, { symbol: 'computeTotal', maxResults: 20 });
    assert.ok(callers.matches.some((m) => m.path === 'src/index.ts'));

    const impls = await findProjectImplementations(workspace, { symbol: 'Worker', maxResults: 20 });
    assert.ok(impls.matches.some((m) => m.path === 'src/index.ts'));

    const entries = await getProjectEntryPoints(workspace);
    assert.ok(entries.entryPoints.some((e) => e.kind === 'library'));
    assert.ok(entries.entryPoints.some((e) => e.path === 'src/index.ts'));
  });

  it('detects tooling, scripts, and config summary', async () => {
    const tooling = await detectProjectTooling(workspace);
    assert.ok(tooling.languages.includes('typescript'));
    assert.equal(tooling.packageManager, 'npm');
    assert.ok(tooling.frameworks.includes('hono'));
    assert.ok(tooling.linters.includes('oxlint'));
    assert.ok(tooling.typeCheckers.includes('tsc'));

    const scripts = await listProjectScripts(workspace);
    assert.ok(scripts.scripts.some((s) => s.name === 'typecheck' && s.category === 'typecheck'));

    const summary = await getProjectConfigSummary(workspace);
    assert.ok(summary.configs.some((c) => c.file === 'package.json'));
  });

  it('does not report verification as passed when every requested check is skipped', async () => {
    await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'sample-app', version: '1.0.0' }), 'utf8');
    const report = await verifyWorkspaceChanges({ workspace } as never, { steps: ['typecheck', 'lint'], cwd: '.' });
    assert.equal(report.allPassed, false);
    assert.deepEqual(report.steps.map((step) => step.status), ['skipped', 'skipped']);
  });

  it('estimates change impact, analyzes failures, and runs advisory review/prepare workflows', async () => {
    const impact = await estimateProjectChangeImpact(workspace, { paths: ['src/helper.ts'] });
    assert.ok(impact.directDependents.includes('src/index.ts'));
    assert.ok(impact.relatedTests.includes('tests/helper.test.ts'));
    assert.ok(impact.suggestedChecks.includes('project_typecheck'));

    const analysis = analyzeProjectFailure({
      command: 'npm run typecheck',
      exitCode: 2,
      stdout: '',
      stderr: "src/index.ts:10:5 - error TS2339: Property 'foo' does not exist on type 'string'.\n",
    });
    assert.ok(analysis.likelyCauses.some((c) => c.includes('TypeScript')));
    assert.equal(analysis.locations[0]?.file, 'src/index.ts');
    assert.equal(analysis.locations[0]?.line, 10);

    await writeFile(
      join(root, 'src', 'helper.ts'),
      'export interface Worker { run(): void; }\nexport function computeTotal(a: number, b: number) { console.log(a); return a + b; }\n',
      'utf8',
    );
    const review = await reviewWorkspaceChanges(workspace);
    assert.ok(review.findings.some((f) => f.category === 'debug-log'));
    assert.ok(review.findings.some((f) => f.category === 'missing-tests'));

    const prepared = await prepareWorkspaceCommit(workspace);
    assert.ok(prepared.recommendedStagePaths.includes('src/helper.ts'));
    assert.equal(prepared.readyToCommit, true);
  });
});
