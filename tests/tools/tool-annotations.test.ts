import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const backendFiles = [
  'src/tools/register.ts',
  'src/tools/register-git.ts',
  'src/tools/register-advanced.ts',
  'src/tools/register-project.ts',
  'src/tools/register-security.ts',
];
const extensionFiles = ['vscode-extension/src/editor-tools.ts'];
const requiredHints = [
  'readOnlyHint',
  'destructiveHint',
  'idempotentHint',
  'openWorldHint',
] as const;

type ToolHints = Record<(typeof requiredHints)[number], boolean>;
type ToolDescriptor = { name: string; path: string; line: number; hints: ToolHints };

function findMatchingBrace(source: string, openingIndex: number): number {
  let depth = 0;
  let quote: string | undefined;
  let lineComment = false;
  let blockComment = false;

  for (let index = openingIndex; index < source.length; index += 1) {
    const char = source[index] ?? '';
    const next = source[index + 1] ?? '';

    if (lineComment) {
      if (char === '\n') lineComment = false;
      continue;
    }
    if (blockComment) {
      if (char === '*' && next === '/') {
        blockComment = false;
        index += 1;
      }
      continue;
    }
    if (quote) {
      if (char === '\\') {
        index += 1;
      } else if (char === quote) {
        quote = undefined;
      }
      continue;
    }
    if (char === '/' && next === '/') {
      lineComment = true;
      index += 1;
      continue;
    }
    if (char === '/' && next === '*') {
      blockComment = true;
      index += 1;
      continue;
    }
    if (char === "'" || char === '"' || char.charCodeAt(0) === 96) {
      quote = char;
      continue;
    }
    if (char === '{') depth += 1;
    if (char === '}') {
      depth -= 1;
      if (depth === 0) return index;
    }
  }

  throw new Error('Unterminated tool configuration object.');
}

function inspectToolRegistrations(relativePath: string): ToolDescriptor[] {
  const source = readFileSync(resolve(projectRoot, relativePath), 'utf8');
  const registrationPattern = /server\.registerTool\(\s*(['"])([A-Za-z0-9_]+)\1\s*,/g;
  const tools: ToolDescriptor[] = [];
  let match: RegExpExecArray | null;

  while ((match = registrationPattern.exec(source)) !== null) {
    const name = match[2];
    if (!name) throw new Error('Invalid tool registration in ' + relativePath + '.');

    let configStart = registrationPattern.lastIndex;
    while (/\s/.test(source[configStart] ?? '')) configStart += 1;
    if (source[configStart] !== '{') {
      throw new Error('Tool config must be an inline object for ' + name + ' in ' + relativePath + '.');
    }

    const configEnd = findMatchingBrace(source, configStart);
    const config = source.slice(configStart, configEnd + 1);
    const annotationMatch = /\bannotations\s*:\s*\{([^}]*)\}/.exec(config);
    if (!annotationMatch) {
      throw new Error('Missing inline annotations for ' + name + ' in ' + relativePath + '.');
    }

    const annotations = annotationMatch[1] ?? '';
    const hints = {} as ToolHints;
    for (const hint of requiredHints) {
      const pattern = new RegExp('\\b' + hint + '\\s*:\\s*(true|false)\\s*(?:,|$)', 'g');
      const matches = annotations.match(pattern) ?? [];
      if (matches.length !== 1) {
        throw new Error('Expected exactly one explicit boolean ' + hint + ' for ' + name + ' in ' + relativePath + '.');
      }
      const value = new RegExp('\\b' + hint + '\\s*:\\s*(true|false)').exec(annotations)?.[1];
      hints[hint] = value === 'true';
    }

    const line = source.slice(0, match.index).split('\n').length;
    tools.push({ name, path: relativePath, line, hints });
    registrationPattern.lastIndex = configEnd + 1;
  }

  return tools;
}

test('all MCP tool registrations declare the four behavior hints as inline booleans', () => {
  const backendTools = backendFiles.flatMap(inspectToolRegistrations);
  const extensionTools = extensionFiles.flatMap(inspectToolRegistrations);
  const allTools = [...backendTools, ...extensionTools];
  const names = allTools.map((tool) => tool.name);
  const duplicates = names.filter((name, index) => names.indexOf(name) !== index);

  assert.equal(backendTools.length, 132, 'backend tool inventory changed; review annotation coverage');
  assert.equal(extensionTools.length, 6, 'VS Code editor tool inventory changed; review annotation coverage');
  assert.equal(new Set(names).size, names.length, 'Duplicate tool registrations: ' + duplicates.join(', '));

  const workspaceScriptTools = [
    'project_build',
    'project_test',
    'project_test_file',
    'project_lint',
    'project_format_check',
    'project_format',
    'project_typecheck',
    'project_coverage',
    'project_build_report',
    'workspace_verify_changes',
  ];
  const backendByName = new Map(backendTools.map((tool) => [tool.name, tool] as const));
  for (const name of workspaceScriptTools) {
    const tool = backendByName.get(name);
    assert.ok(tool, 'Missing project script tool registration: ' + name);
    assert.deepEqual(tool.hints, {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    }, name + ' runs workspace-defined scripts and must advertise their execution side effects.');
  }
});
