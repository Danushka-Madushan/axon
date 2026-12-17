import { lstat, mkdir, readdir, rename, rmdir } from 'node:fs/promises';
import { dirname } from 'node:path';

async function inspectDirectory(path: string): Promise<boolean> {
  try {
    const info = await lstat(path);
    if (!info.isDirectory() || info.isSymbolicLink()) {
      throw new Error(`State path is not a real directory: ${path}`);
    }
    return true;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false;
    throw error;
  }
}

/**
 * Move a previous product state directory to its new location without
 * overwriting data. If both locations contain data, stop and ask the owner to
 * reconcile them manually rather than guessing which OAuth state to keep.
 */
export async function migrateStateDirectory(
  legacyDirectory: string,
  currentDirectory: string,
): Promise<string> {
  if (legacyDirectory === currentDirectory) return currentDirectory;

  const legacyExists = await inspectDirectory(legacyDirectory);
  const currentExists = await inspectDirectory(currentDirectory);

  if (legacyExists && currentExists) {
    const currentEntries = await readdir(currentDirectory);
    if (currentEntries.length > 0) {
      throw new Error(
        `Both legacy and current MCP-IO state directories exist. No data was changed. Back up and reconcile "${legacyDirectory}" and "${currentDirectory}", then restart MCP-IO.`,
      );
    }
    await rmdir(currentDirectory);
  }

  if (legacyExists) {
    await mkdir(dirname(currentDirectory), { recursive: true });
    await rename(legacyDirectory, currentDirectory);
  } else {
    await mkdir(currentDirectory, { recursive: true, mode: 0o700 });
  }

  await inspectDirectory(currentDirectory);
  return currentDirectory;
}