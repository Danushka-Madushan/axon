import * as vscode from 'vscode';
import type { SidebarState } from '../sidebar-provider.js';
import {
  buildQuickActionItems,
  buildGeminiCliConfig,
  selectMcpEndpoint,
  type QuickActionModelItem,
} from './quick-actions-model.js';

type QuickAction =
  | 'copy-endpoint' | 'copy-token-endpoint' | 'copy-gemini-config'
  | 'open-control-center' | 'toggle-turbo' | 'open-settings'
  | 'start' | 'restart' | 'stop' | 'status' | 'output';

interface QuickActionItem extends vscode.QuickPickItem {
  readonly action?: QuickAction;
}

export interface QuickActionsContext {
  getState(): SidebarState;
  start(): Promise<void>;
  stop(): Promise<void>;
  restart(): Promise<void>;
  setTurboMode(enabled: boolean): Promise<boolean>;
  revealControlCenter(): void;
  showStatus(): void;
  showOutput(): void;
  logError(message: string): void;
}

export function showQuickActions(context: QuickActionsContext): void {
  const picker = vscode.window.createQuickPick<QuickActionItem>();
  picker.title = 'MCP-IO · Quick Actions';
  picker.placeholder = 'Search actions…';
  picker.matchOnDescription = true;
  picker.matchOnDetail = true;
  picker.ignoreFocusOut = false;
  picker.items = toQuickPickItems(buildQuickActionItems(context.getState()));

  let busy = false;
  let disposed = false;
  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    picker.dispose();
  };

  picker.onDidHide(dispose);
  picker.onDidAccept(() => {
    const item = picker.selectedItems[0];
    if (!item?.action || busy) return;
    busy = true;
    picker.busy = true;
    void runAction(item.action, context).catch((error: unknown) => {
      const detail = error instanceof Error ? error.message : 'The action could not be completed.';
      context.logError(`Quick Action failed: ${detail}`);
      void vscode.window.showErrorMessage(`MCP-IO: ${detail}`);
    }).finally(() => {
      busy = false;
      if (!disposed) {
        picker.busy = false;
        picker.items = toQuickPickItems(buildQuickActionItems(context.getState()));
      }
    });
  });
  picker.show();
}

function toQuickPickItems(items: readonly QuickActionModelItem[]): QuickActionItem[] {
  return items.map((item) => ({
    label: item.label,
    ...(item.description === undefined ? {} : { description: item.description }),
    ...(item.detail === undefined ? {} : { detail: item.detail }),
    ...(item.alwaysShow === undefined ? {} : { alwaysShow: item.alwaysShow }),
    ...(item.action === undefined ? {} : { action: item.action as QuickAction }),
  }));
}

async function runAction(action: QuickAction, context: QuickActionsContext): Promise<void> {
  const state = context.getState();
  switch (action) {
    case 'copy-endpoint': {
      const selected = selectMcpEndpoint(state);
      if (!selected) throw new Error('No usable MCP endpoint is available. Start MCP-IO or configure a connection first.');
      await vscode.env.clipboard.writeText(selected.endpoint);
      void vscode.window.showInformationMessage(`MCP-IO ${selected.target} MCP endpoint copied.`);
      return;
    }
    case 'copy-token-endpoint':
      void vscode.window.showWarningMessage('MCP-IO does not support access tokens in URL query parameters. Use a client that supports OAuth Bearer authentication.');
      return;
    case 'copy-gemini-config': {
      const selected = selectMcpEndpoint(state);
      if (!selected) throw new Error('No usable MCP endpoint is available. Start MCP-IO or configure a connection first.');
      await vscode.env.clipboard.writeText(buildGeminiCliConfig(selected.endpoint));
      void vscode.window.showInformationMessage('Gemini CLI configuration copied. Merge the mcpServers entry into ~/.gemini/settings.json; keep your other settings.');
      return;
    }
    case 'open-control-center':
      context.revealControlCenter();
      return;
    case 'toggle-turbo':
      if (state.server.status !== 'running') throw new Error('Start MCP-IO before enabling Turbo Mode.');
      {
        const active = await context.setTurboMode(!state.server.turboMode);
        if (active) void vscode.window.showInformationMessage('MCP-IO Turbo Mode is On for this session.');
        else if (state.server.turboMode) void vscode.window.showInformationMessage('MCP-IO Turbo Mode is Off. Approval prompts are restored.');
      }
      return;
    case 'open-settings':
      await vscode.commands.executeCommand('workbench.action.openSettings', '@ext:mcp-io.mcp-io-vscode');
      return;
    case 'start':
      await context.start();
      return;
    case 'restart':
      await context.restart();
      return;
    case 'stop':
      await context.stop();
      return;
    case 'status':
      context.showStatus();
      return;
    case 'output':
      context.showOutput();
      return;
  }
}
