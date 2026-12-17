import * as vscode from 'vscode';
import { z } from 'zod';
import {
  getWorkspaceRelativePath,
  resolveWorkspacePath,
  type EditorToolRegistrar,
  type Workspace,
} from 'localbridge-mcp';

const MAX_SYMBOLS = 1_000;
const MAX_LOCATIONS = 200;
const MAX_HOVERS = 8;
const MAX_HOVER_CHARS = 12_000;
const MAX_DIAGNOSTICS = 500;
const PROVIDER_TIMEOUT_MS = 15_000;

const pathInputSchema = z.object({
  path: z.string().trim().min(1).max(1_024),
});

const positionInputSchema = pathInputSchema.extend({
  line: z.number().int().min(1).max(1_000_000),
  character: z.number().int().min(1).max(1_000_000),
});

const rangeSchema = z.object({
  start: z.object({ line: z.number().int(), character: z.number().int() }),
  end: z.object({ line: z.number().int(), character: z.number().int() }),
});

const symbolSchema = z.object({
  name: z.string(),
  kind: z.string(),
  detail: z.string().nullable(),
  path: z.string(),
  parent: z.string().nullable(),
  range: rangeSchema,
  selectionRange: rangeSchema,
});

const symbolsOutputSchema = z.object({
  path: z.string(),
  languageId: z.string(),
  symbols: z.array(symbolSchema),
  count: z.number().int().nonnegative(),
  truncated: z.boolean(),
});

const locationsOutputSchema = z.object({
  sourcePath: z.string(),
  locations: z.array(z.object({
    path: z.string(),
    range: rangeSchema,
  })),
  count: z.number().int().nonnegative(),
  truncated: z.boolean(),
});

const hoverOutputSchema = z.object({
  path: z.string(),
  line: z.number().int(),
  character: z.number().int(),
  contents: z.array(z.string()),
  count: z.number().int().nonnegative(),
  truncated: z.boolean(),
});

const activeEditorOutputSchema = z.object({
  active: z.boolean(),
  path: z.string().nullable(),
  languageId: z.string().nullable(),
  version: z.number().int().nullable(),
  lineCount: z.number().int().nullable(),
  selection: z.object({
    start: z.object({ line: z.number().int(), character: z.number().int() }),
    end: z.object({ line: z.number().int(), character: z.number().int() }),
    isEmpty: z.boolean(),
  }).nullable(),
  cursor: z.object({ line: z.number().int(), character: z.number().int() }).nullable(),
});

const diagnosticsInputSchema = z.object({
  file: z.string().trim().min(1).max(1_024).optional(),
  errorsOnly: z.boolean().default(false),
  warningsOnly: z.boolean().default(false),
}).superRefine((value, context) => {
  if (value.errorsOnly && value.warningsOnly) {
    context.addIssue({
      code: 'custom',
      message: 'Choose either errorsOnly or warningsOnly, not both.',
    });
  }
});

const diagnosticsOutputSchema = z.object({
  diagnostics: z.array(z.object({
    path: z.string(),
    severity: z.enum(['error', 'warning', 'information', 'hint']),
    code: z.string().nullable(),
    source: z.string().nullable(),
    message: z.string(),
    range: rangeSchema,
  })),
  count: z.number().int().nonnegative(),
  truncated: z.boolean(),
});

function successResult(output: Record<string, unknown>, text: string) {
  return {
    structuredContent: output,
    content: [{ type: 'text' as const, text }],
  };
}

function errorResult(error: unknown) {
  return {
    isError: true,
    content: [{
      type: 'text' as const,
      text: error instanceof Error ? error.message : 'An unexpected VS Code integration error occurred.',
    }],
  };
}

function toRange(range: vscode.Range | vscode.Selection) {
  return {
    start: {
      line: range.start.line + 1,
      character: range.start.character + 1,
    },
    end: {
      line: range.end.line + 1,
      character: range.end.character + 1,
    },
  };
}

function symbolKindName(kind: vscode.SymbolKind): string {
  return vscode.SymbolKind[kind] ?? String(kind);
}

function redactDiagnosticMessage(value: string): string {
  return value
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED]')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, '[REDACTED]')
    .replace(/\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g, '[REDACTED]')
    .replace(/\bAIza[0-9A-Za-z_-]{30,}\b/g, '[REDACTED]')
    .replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, '[REDACTED]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]{16,}={0,2}/gi, 'Bearer [REDACTED]')
    .replace(/\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|passwd|secret)[A-Z0-9_]*\s*[:=]\s*["']?([^\s"'\x60]{8,})/gi, '[REDACTED CREDENTIAL ASSIGNMENT]');
}

async function withProviderTimeout<T>(label: string, operation: PromiseLike<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve(operation),
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`The VS Code ${label} provider did not respond within ${PROVIDER_TIMEOUT_MS} ms.`)), PROVIDER_TIMEOUT_MS);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function getSafeRelativePath(workspace: Workspace, uri: vscode.Uri): Promise<string | undefined> {
  if (uri.scheme !== 'file') return undefined;
  try {
    const relativePath = getWorkspaceRelativePath(workspace, uri.fsPath);
    await resolveWorkspacePath(workspace, relativePath, {
      operation: 'read',
      mustExist: true,
    });
    return relativePath.replace(/\\/g, '/');
  } catch {
    return undefined;
  }
}

async function openWorkspaceDocument(workspace: Workspace, path: string): Promise<{
  document: vscode.TextDocument;
  absolutePath: string;
  relativePath: string;
}> {
  const absolutePath = await resolveWorkspacePath(workspace, path, {
    operation: 'read',
    mustExist: true,
  });
  const document = await vscode.workspace.openTextDocument(vscode.Uri.file(absolutePath));
  return {
    document,
    absolutePath,
    relativePath: getWorkspaceRelativePath(workspace, absolutePath).replace(/\\/g, '/'),
  };
}

function toPosition(document: vscode.TextDocument, line: number, character: number): vscode.Position {
  if (line < 1 || line > document.lineCount) {
    throw new Error(`Line ${line} is outside the document. Valid lines are 1–${document.lineCount}.`);
  }
  const lineText = document.lineAt(line - 1).text;
  if (character < 1 || character > lineText.length + 1) {
    throw new Error(`Character ${character} is outside line ${line}. Valid positions are 1–${lineText.length + 1}.`);
  }
  return new vscode.Position(line - 1, character - 1);
}

async function normalizeLocation(
  workspace: Workspace,
  location: vscode.Location | vscode.LocationLink,
): Promise<{ path: string; range: ReturnType<typeof toRange> } | undefined> {
  const isLink = 'targetUri' in location;
  const uri = isLink ? location.targetUri : location.uri;
  const range = isLink
    ? (location.targetSelectionRange ?? location.targetRange)
    : location.range;
  const path = await getSafeRelativePath(workspace, uri);
  if (!path) return undefined;
  return { path, range: toRange(range) };
}

function hoverContentToString(content: vscode.MarkedString | vscode.MarkdownString): string {
  if (typeof content === 'string') return content;
  if ('value' in content && typeof content.value === 'string') {
    if ('language' in content && typeof content.language === 'string' && content.language.length > 0) {
      return `\`\`\`${content.language}\n${content.value}\n\`\`\``;
    }
    return content.value;
  }
  return String(content);
}

export const registerVscodeEditorTools: EditorToolRegistrar = (server, workspace) => {
  server.registerTool(
    'lsp_document_symbols',
    {
      title: 'List symbols in a workspace file',
      description: 'Ask VS Code language providers for document symbols in a workspace-relative file. Results include symbol kind, detail, parent and source ranges. Secret paths are blocked and output is bounded.',
      inputSchema: pathInputSchema,
      outputSchema: symbolsOutputSchema,
      annotations: {
        title: 'List document symbols',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ path }) => {
      try {
        const { document, relativePath } = await openWorkspaceDocument(workspace, path);
        const symbols = await withProviderTimeout(
          'document symbols',
          vscode.commands.executeCommand<Array<vscode.DocumentSymbol | vscode.SymbolInformation> | undefined>(
            'vscode.executeDocumentSymbolProvider',
            document.uri,
          ),
        );
        const output: Array<z.infer<typeof symbolSchema>> = [];
        const add = async (
          symbol: vscode.DocumentSymbol | vscode.SymbolInformation,
          parent: string | null,
        ): Promise<void> => {
          if (output.length >= MAX_SYMBOLS) return;
          if ('location' in symbol) {
            const location = await normalizeLocation(workspace, symbol.location);
            if (location) {
              output.push({
                name: symbol.name,
                kind: symbolKindName(symbol.kind),
                detail: null,
                path: location.path,
                parent,
                range: location.range,
                selectionRange: location.range,
              });
            }
            return;
          }
          output.push({
            name: symbol.name,
            kind: symbolKindName(symbol.kind),
            detail: symbol.detail || null,
            path: relativePath,
            parent,
            range: toRange(symbol.range),
            selectionRange: toRange(symbol.selectionRange),
          });
          for (const child of symbol.children) {
            if (output.length >= MAX_SYMBOLS) break;
            await add(child, symbol.name);
          }
        };
        for (const symbol of symbols ?? []) {
          if (output.length >= MAX_SYMBOLS) break;
          await add(symbol, null);
        }
        const result = {
          path: relativePath,
          languageId: document.languageId,
          symbols: output,
          count: output.length,
          truncated: (symbols?.length ?? 0) > output.length || output.length >= MAX_SYMBOLS,
        };
        return successResult(result, output.map((item) =>
          `${item.kind} ${item.name}${item.parent ? ` (inside ${item.parent})` : ''} — ${item.path}:${item.range.start.line}:${item.range.start.character}`,
        ).join('\n') || 'No document symbols were returned by the active VS Code language providers.');
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'lsp_go_to_definition',
    {
      title: 'Find a symbol definition',
      description: 'Ask VS Code language providers for definitions at a 1-based line and character in a workspace-relative file. Locations outside the selected workspace or in secret paths are omitted.',
      inputSchema: positionInputSchema,
      outputSchema: locationsOutputSchema,
      annotations: {
        title: 'Go to definition',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ path, line, character }) => {
      try {
        const { document, relativePath } = await openWorkspaceDocument(workspace, path);
        const position = toPosition(document, line, character);
        const found = await withProviderTimeout(
          'definition',
          vscode.commands.executeCommand<Array<vscode.Location | vscode.LocationLink> | undefined>(
            'vscode.executeDefinitionProvider',
            document.uri,
            position,
          ),
        );
        const mapped = await Promise.all((found ?? []).slice(0, MAX_LOCATIONS).map((item) => normalizeLocation(workspace, item)));
        const locations = mapped.filter((item): item is NonNullable<typeof item> => item !== undefined);
        const result = {
          sourcePath: relativePath,
          locations,
          count: locations.length,
          truncated: (found?.length ?? 0) > MAX_LOCATIONS,
        };
        return successResult(result, locations.map((item) =>
          `${item.path}:${item.range.start.line}:${item.range.start.character}`,
        ).join('\n') || 'No definition was returned by the available VS Code language providers.');
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'lsp_find_references',
    {
      title: 'Find workspace references to a symbol',
      description: 'Ask VS Code language providers for references at a 1-based line and character in a workspace-relative file. Results are limited to safe paths inside the selected workspace.',
      inputSchema: positionInputSchema,
      outputSchema: locationsOutputSchema,
      annotations: {
        title: 'Find symbol references',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ path, line, character }) => {
      try {
        const { document, relativePath } = await openWorkspaceDocument(workspace, path);
        const position = toPosition(document, line, character);
        const found = await withProviderTimeout(
          'references',
          vscode.commands.executeCommand<vscode.Location[] | undefined>(
            'vscode.executeReferenceProvider',
            document.uri,
            position,
          ),
        );
        const mapped = await Promise.all((found ?? []).slice(0, MAX_LOCATIONS).map((item) => normalizeLocation(workspace, item)));
        const locations = mapped.filter((item): item is NonNullable<typeof item> => item !== undefined);
        const result = {
          sourcePath: relativePath,
          locations,
          count: locations.length,
          truncated: (found?.length ?? 0) > MAX_LOCATIONS,
        };
        return successResult(result, locations.map((item) =>
          `${item.path}:${item.range.start.line}:${item.range.start.character}`,
        ).join('\n') || 'No references were returned by the available VS Code language providers.');
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'lsp_hover',
    {
      title: 'Get type and documentation hover information',
      description: 'Ask VS Code language providers for hover information at a 1-based line and character in a workspace-relative file. Markdown output is bounded to keep responses manageable.',
      inputSchema: positionInputSchema,
      outputSchema: hoverOutputSchema,
      annotations: {
        title: 'Get symbol hover information',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ path, line, character }) => {
      try {
        const { document, relativePath } = await openWorkspaceDocument(workspace, path);
        const position = toPosition(document, line, character);
        const hovers = await withProviderTimeout(
          'hover',
          vscode.commands.executeCommand<vscode.Hover[] | undefined>(
            'vscode.executeHoverProvider',
            document.uri,
            position,
          ),
        );
        const contents = (hovers ?? []).slice(0, MAX_HOVERS)
          .flatMap((hover) => hover.contents.map(hoverContentToString))
          .filter((value) => value.length > 0)
          .map((value) => value.slice(0, MAX_HOVER_CHARS));
        const result = {
          path: relativePath,
          line,
          character,
          contents,
          count: contents.length,
          truncated: (hovers?.length ?? 0) > MAX_HOVERS || contents.some((item) => item.length >= MAX_HOVER_CHARS),
        };
        return successResult(result, contents.join('\n\n---\n\n') || 'No hover information was returned by the available VS Code language providers.');
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'get_active_editor',
    {
      title: 'Get the active workspace editor',
      description: 'Return the active editor path, language, selection and cursor position. Editors outside the selected workspace, non-file editors and secret paths are not disclosed.',
      inputSchema: undefined,
      outputSchema: activeEditorOutputSchema,
      annotations: {
        title: 'Get active editor',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      try {
        const editor = vscode.window.activeTextEditor;
        if (!editor) {
          const result = {
            active: false,
            path: null,
            languageId: null,
            version: null,
            lineCount: null,
            selection: null,
            cursor: null,
          };
          return successResult(result, 'There is no active text editor.');
        }
        const path = await getSafeRelativePath(workspace, editor.document.uri);
        if (!path) {
          const result = {
            active: false,
            path: null,
            languageId: null,
            version: null,
            lineCount: null,
            selection: null,
            cursor: null,
          };
          return successResult(result, 'The active editor is outside the selected workspace or is not a safe file document.');
        }
        const result = {
          active: true,
          path,
          languageId: editor.document.languageId,
          version: editor.document.version,
          lineCount: editor.document.lineCount,
          selection: {
            start: {
              line: editor.selection.start.line + 1,
              character: editor.selection.start.character + 1,
            },
            end: {
              line: editor.selection.end.line + 1,
              character: editor.selection.end.character + 1,
            },
            isEmpty: editor.selection.isEmpty,
          },
          cursor: {
            line: editor.selection.active.line + 1,
            character: editor.selection.active.character + 1,
          },
        };
        return successResult(result, `${path} (${result.languageId}) — cursor ${result.cursor.line}:${result.cursor.character}${result.selection.isEmpty ? '' : `, selection ${result.selection.start.line}:${result.selection.start.character}–${result.selection.end.line}:${result.selection.end.character}`}`);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'get_diagnostics',
    {
      title: 'Get workspace language diagnostics',
      description: 'Read errors and warnings reported by VS Code language services. Results are restricted to safe file paths inside the selected workspace, redact common credential formats and are bounded.',
      inputSchema: diagnosticsInputSchema,
      outputSchema: diagnosticsOutputSchema,
      annotations: {
        title: 'Get diagnostics',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ file, errorsOnly, warningsOnly }) => {
      try {
        const selectedAbsolutePath = file === undefined
          ? undefined
          : await resolveWorkspacePath(workspace, file, { operation: 'read', mustExist: true });
        const all: Array<z.infer<typeof diagnosticsOutputSchema>['diagnostics'][number]> = [];
        let total = 0;
        for (const [uri, entries] of vscode.languages.getDiagnostics()) {
          const relativePath = await getSafeRelativePath(workspace, uri);
          if (!relativePath) continue;
          if (selectedAbsolutePath !== undefined && uri.fsPath !== selectedAbsolutePath) continue;
          for (const item of entries) {
            const severity = item.severity === vscode.DiagnosticSeverity.Error
              ? 'error'
              : item.severity === vscode.DiagnosticSeverity.Warning
                ? 'warning'
                : item.severity === vscode.DiagnosticSeverity.Information
                  ? 'information'
                  : 'hint';
            if (errorsOnly && severity !== 'error') continue;
            if (warningsOnly && severity !== 'warning') continue;
            total += 1;
            if (all.length >= MAX_DIAGNOSTICS) continue;
            const codeValue = typeof item.code === 'object' && item.code !== null
              ? item.code.value
              : item.code;
            all.push({
              path: relativePath,
              severity,
              code: codeValue === undefined ? null : String(codeValue),
              source: item.source ?? null,
              message: redactDiagnosticMessage(item.message).slice(0, 2_000),
              range: toRange(item.range),
            });
          }
        }
        const result = {
          diagnostics: all,
          count: total,
          truncated: total > MAX_DIAGNOSTICS,
        };
        const text = all.map((item) =>
          `${item.severity.toUpperCase()} ${item.path}:${item.range.start.line}:${item.range.start.character} ${item.message}`,
        ).join('\n') || 'No matching diagnostics were reported by VS Code language services.';
        return successResult(result, text);
      } catch (error) {
        return errorResult(error);
      }
    },
  );
};
