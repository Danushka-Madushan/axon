import { join, dirname } from 'node:path';
import * as vscode from 'vscode';
import { migrateStateDirectory } from 'mcp-io';

const LEGACY_EXTENSION_ID = 'localbridge.localbridge-vscode';
const LEGACY_CONFIGURATION_NAMESPACE = 'localbridge';
const SETTINGS_KEYS = [
  'port',
  'publicUrl',
  'readOnly',
  'enableExec',
  'allowMutationsWithReadScope',
  'allowedCommands',
  'deniedCommands',
  'commandTimeoutMs',
] as const;

const CONFIGURATION_SCOPES = [
  { field: 'globalValue', target: vscode.ConfigurationTarget.Global },
  { field: 'workspaceValue', target: vscode.ConfigurationTarget.Workspace },
  { field: 'workspaceFolderValue', target: vscode.ConfigurationTarget.WorkspaceFolder },
] as const;

/** Preserve the previous extension's global storage before the new ID is used. */
export async function migrateLegacyExtensionStorage(context: vscode.ExtensionContext): Promise<void> {
  const currentDirectory = context.globalStorageUri.fsPath;
  const legacyDirectory = join(dirname(currentDirectory), LEGACY_EXTENSION_ID);
  await migrateStateDirectory(legacyDirectory, currentDirectory);
}

/** Move saved settings and workspace selection to the new MCP-IO identifiers. */
export async function migrateLegacyExtensionSettings(context: vscode.ExtensionContext): Promise<number> {
  const legacy = vscode.workspace.getConfiguration(LEGACY_CONFIGURATION_NAMESPACE);
  const current = vscode.workspace.getConfiguration('mcp-io');
  let migratedCount = 0;

  for (const key of SETTINGS_KEYS) {
    const previous = legacy.inspect(key);
    for (const scope of CONFIGURATION_SCOPES) {
      const oldValue = previous?.[scope.field];
      if (oldValue === undefined) continue;

      const existing = current.inspect(key)?.[scope.field];
      if (existing === undefined) {
        await current.update(key, oldValue, scope.target);
        migratedCount += 1;
      }
      // Remove the old scoped setting only after the new setting is present.
      await legacy.update(key, undefined, scope.target);
    }
  }

  const previousWorkspace = context.workspaceState.get<string>('localbridge.lastWorkspace');
  const currentWorkspace = context.workspaceState.get<string>('mcp-io.lastWorkspace');
  if (currentWorkspace === undefined && previousWorkspace !== undefined) {
    await context.workspaceState.update('mcp-io.lastWorkspace', previousWorkspace);
    migratedCount += 1;
  }
  if (previousWorkspace !== undefined) {
    await context.workspaceState.update('localbridge.lastWorkspace', undefined);
  }

  return migratedCount;
}