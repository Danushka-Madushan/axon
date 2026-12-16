import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { createHash } from 'node:crypto';
import { createWorkspace } from '../../src/core/workspace.js';
import {
  getSafeEnvironment,
  getWorkspaceInfo,
  globFilesInputSchema,
  globWorkspaceFiles,
  listFilesInputSchema,
  listWorkspaceFiles,
  readFileInputSchema,
  readWorkspaceFile,
  searchFileInputSchema,
  searchWorkspaceFiles,
} from '../../src/tools/inspection.js';

describe('workspace inspection tools', () => {
  let temporaryRoot: string;
  let workspaceRoot: string;
  let workspace: Awaited<ReturnType<typeof createWorkspace>>;

  beforeEach(async () => {
    temporaryRoot = await mkdtemp(join(tmpdir(), 'localbridge-inspection-'));
    workspaceRoot = join(temporaryRoot, 'project');
    await mkdir(join(workspaceRoot, 'src', 'lib'), { recursive: true });
    await mkdir(join(workspaceRoot, 'node_modules', 'private-package'), { recursive: true });
    await writeFile(join(workspaceRoot, 'package.json'), '{"name":"sample"}', 'utf8');
    await writeFile(join(workspaceRoot, 'src', 'index.ts'), 'alpha\nbeta\nalpha again\n', 'utf8');
    await writeFile(join(workspaceRoot, 'src', 'lib', 'helper.ts'), 'helper alpha', 'utf8');
    await writeFile(join(workspaceRoot, '.env'), 'TOKEN=do-not-read', 'utf8');
    await writeFile(join(workspaceRoot, 'node_modules', 'private-package', 'index.js'), 'secret', 'utf8');
    workspace = await createWorkspace(workspaceRoot);
  });

  afterEach(async () => {
    await rm(temporaryRoot, { recursive: true, force: true });
  });

  it('lists files deterministically and omits secret/dependency paths', async () => {
    const input = listFilesInputSchema.parse({ recursive: true, maxDepth: 5, limit: 50 });
    const result = await listWorkspaceFiles(workspace, input);
    const paths = result.entries.map((entry) => entry.path);

    assert.deepEqual(paths, [...paths].sort((left, right) =>
      left.localeCompare(right, 'en', { sensitivity: 'base' }) || left.localeCompare(right, 'en'),
    ));
    assert.ok(paths.includes('src/index.ts'));
    assert.ok(paths.includes('src/lib/helper.ts'));
    assert.ok(!paths.some((path) => path.includes('node_modules') || path.startsWith('.env')));
  });

  it('paginates list results with a stable offset', async () => {
    await writeFile(join(workspaceRoot, 'README.md'), 'readme', 'utf8');
    const first = await listWorkspaceFiles(workspace, listFilesInputSchema.parse({ limit: 1 }));
    assert.equal(first.returnedCount, 1);
    assert.equal(first.nextOffset, 1);
    const second = await listWorkspaceFiles(workspace, listFilesInputSchema.parse({ limit: 1, offset: 1 }));
    assert.equal(second.returnedCount, 1);
    assert.notEqual(second.entries[0]?.path, first.entries[0]?.path);
  });

  it('reads a bounded line range and hashes the complete file', async () => {
    const content = 'alpha\nbeta\nalpha again\n';
    const filePath = join(workspaceRoot, 'src', 'index.ts');
    await writeFile(filePath, content, 'utf8');
    const result = await readWorkspaceFile(workspace, readFileInputSchema.parse({ path: 'src/index.ts', offset: 2, limit: 1 }));

    assert.equal(result.lines[0]?.line, 2);
    assert.equal(result.lines[0]?.text, 'beta');
    assert.equal(result.totalLines, 3);
    assert.equal(result.sha256, createHash('sha256').update(await readFile(filePath)).digest('hex'));
    assert.equal(result.nextOffset, 3);
  });

  it('caps very long output lines and marks the truncation', async () => {
    await writeFile(join(workspaceRoot, 'long-line.txt'), 'x'.repeat(5_000), 'utf8');
    const result = await readWorkspaceFile(workspace, readFileInputSchema.parse({ path: 'long-line.txt' }));
    assert.equal(result.lines[0]?.text.length, 400);
    assert.equal(result.lines[0]?.truncated, true);
    assert.equal(result.sha256.length, 64);
  });

  it('rejects binary and non-UTF-8 file contents', async () => {
    await writeFile(join(workspaceRoot, 'binary.dat'), Buffer.from([0, 1, 2, 3]));
    await writeFile(join(workspaceRoot, 'invalid.txt'), Buffer.from([0xc3, 0x28]));

    await assert.rejects(readWorkspaceFile(workspace, readFileInputSchema.parse({ path: 'binary.dat' })), /binary/i);
    await assert.rejects(readWorkspaceFile(workspace, readFileInputSchema.parse({ path: 'invalid.txt' })), /UTF-8/i);
  });

  it('finds files with recursive glob patterns relative to the selected directory', async () => {
    const result = await globWorkspaceFiles(workspace, globFilesInputSchema.parse({ pattern: '**/*.ts', path: 'src' }));
    assert.deepEqual(result.files.map((file) => file.path), ['src/index.ts', 'src/lib/helper.ts']);
  });

  it('searches literal text and safe regular expressions with path filters', async () => {
    const literal = await searchWorkspaceFiles(workspace, searchFileInputSchema.parse({
      query: 'alpha', path: 'src', include: '**/*.ts', caseSensitive: true,
    }));
    assert.equal(literal.returnedCount, 3);
    assert.equal(literal.matches[0]?.path, 'src/index.ts');

    const regex = await searchWorkspaceFiles(workspace, searchFileInputSchema.parse({
      query: '^alpha', path: 'src', include: '*.ts', isRegex: true,
    }));
    assert.equal(regex.returnedCount, 2);
  });

  it('rejects potentially unsafe regular expressions', async () => {
    await assert.rejects(
      searchWorkspaceFiles(workspace, searchFileInputSchema.parse({ query: '(a+)+$', isRegex: true })),
      /potentially unsafe/i,
    );
  });

  it('reports safe project and runtime metadata', async () => {
    const info = await getWorkspaceInfo(workspace);
    const environment = getSafeEnvironment();

    assert.equal(info.projectType, 'javascript-typescript');
    assert.ok(info.markers.includes('package.json'));
    assert.equal(environment.runtime === 'node' || environment.runtime === 'bun', true);
    assert.ok(environment.runtimeVersion.length > 0);
    assert.equal(Object.hasOwn(environment, 'environmentVariables'), false);
  });
});