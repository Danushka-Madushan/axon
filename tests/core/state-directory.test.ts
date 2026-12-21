import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { migrateStateDirectory } from '../../src/core/state-directory.js';

describe('product state-directory migration', () => {
  it('moves legacy state without changing its contents', async () => {
    const home = await mkdtemp(join(tmpdir(), 'axon-state-migrate-'));
    const legacy = join(home, '.localbridge');
    const current = join(home, '.axon');
    try {
      await mkdir(join(legacy, 'oauth'), { recursive: true });
      await writeFile(join(legacy, 'oauth', 'tokens.json'), '{"tokens":[]}', 'utf8');

      assert.equal(await migrateStateDirectory(legacy, current), current);
      assert.equal(await readFile(join(current, 'oauth', 'tokens.json'), 'utf8'), '{"tokens":[]}');
      await assert.rejects(lstat(legacy), { code: 'ENOENT' });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it('migrates previous axon state into the axon state directory', async () => {
    const home = await mkdtemp(join(tmpdir(), 'axon-state-legacy-axon-'));
    const legacy = join(home, '.axon');
    const current = join(home, '.axon');
    try {
      await mkdir(join(legacy, 'oauth'), { recursive: true });
      await writeFile(join(legacy, 'oauth', 'tokens.json'), '{"tokens":[]}', 'utf8');

      assert.equal(await migrateStateDirectory(legacy, current), current);
      assert.equal(await readFile(join(current, 'oauth', 'tokens.json'), 'utf8'), '{"tokens":[]}');
      await assert.rejects(lstat(legacy), { code: 'ENOENT' });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it('creates the current state directory for a fresh installation', async () => {
    const home = await mkdtemp(join(tmpdir(), 'axon-state-new-'));
    const current = join(home, '.axon');
    try {
      assert.equal(await migrateStateDirectory(join(home, '.localbridge'), current), current);
      assert.ok((await lstat(current)).isDirectory());
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it('does not overwrite either directory when both contain data', async () => {
    const home = await mkdtemp(join(tmpdir(), 'axon-state-conflict-'));
    const legacy = join(home, '.localbridge');
    const current = join(home, '.axon');
    try {
      await mkdir(legacy);
      await mkdir(current);
      await writeFile(join(legacy, 'legacy.txt'), 'legacy', 'utf8');
      await writeFile(join(current, 'current.txt'), 'current', 'utf8');

      await assert.rejects(migrateStateDirectory(legacy, current), /Both legacy and current axon state directories exist/);
      assert.equal(await readFile(join(legacy, 'legacy.txt'), 'utf8'), 'legacy');
      assert.equal(await readFile(join(current, 'current.txt'), 'utf8'), 'current');
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it('refuses a symbolic-link state directory', async () => {
    const home = await mkdtemp(join(tmpdir(), 'axon-state-link-'));
    const legacy = join(home, '.localbridge');
    const target = join(home, 'outside');
    try {
      await mkdir(target);
      await symlink(target, legacy, process.platform === 'win32' ? 'junction' : 'dir');
      await assert.rejects(migrateStateDirectory(legacy, join(home, '.axon')), /not a real directory/);
      assert.equal((await lstat(legacy)).isSymbolicLink(), true);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
