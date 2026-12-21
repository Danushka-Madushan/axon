import { join, dirname } from 'node:path';
import * as vscode from 'vscode';
import { migrateStateDirectory } from 'axon';

const LEGACY_EXTENSION_IDS = ['localbridge.localbridge-vscode'] as const;
const LEGACY_CONFIGURATION_NAMESPACES = ['localbridge'] as const;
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

/** Preserve prior extension storage from the previous LocalBridge identifier. */
export async function migrateLegacyExtensionStorage(context: vscode.ExtensionContext): Promise<void> {
  const currentDirectory = context.globalStorageUri.fsPath;
  for (const extensionId of LEGACY_EXTENSION_IDS) {
    const legacyDirectory = join(dirname(currentDirectory), extensionId);
    await migrateStateDirectory(legacyDirectory, currentDirectory);
  }
}

/** Move saved settings into axon while keeping stable internal extension state keys. */
export async function migrateLegacyExtensionSettings(context: vscode.ExtensionContext): Promise<number> {
  const current = vscode.workspace.getConfiguration('axon');
  let migratedCount = 0;

  for (const namespace of LEGACY_CONFIGURATION_NAMESPACES) {
    const legacy = vscode.workspace.getConfiguration(namespace);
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
        // Remove an old scoped value only after the axon setting is present.
        await legacy.update(key, undefined, scope.target);
      }
    }
  }

  const previousWorkspace = context.workspaceState.get<string>('localbridge.lastWorkspace');
  const currentWorkspace = context.workspaceState.get<string>('axon.lastWorkspace');
  if (currentWorkspace === undefined && previousWorkspace !== undefined) {
    await context.workspaceState.update('axon.lastWorkspace', previousWorkspace);
    migratedCount += 1;
  }
  if (previousWorkspace !== undefined) {
    await context.workspaceState.update('localbridge.lastWorkspace', undefined);
  }

  return migratedCount;
}
