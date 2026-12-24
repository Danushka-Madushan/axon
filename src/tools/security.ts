import { constants as fsConstants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { extname, isAbsolute, join, relative, sep } from 'node:path';
import { z } from 'zod';
import { isSensitiveRelativePath, shouldIgnoreDirectory } from '../core/policy.js';
import type { Workspace } from '../core/workspace.js';
import { getGitLog, getGitStatus } from './git.js';
import { analyzeProjectFailure, projectAnalyzeFailureInputSchema } from './project-runner.js';

const MAX_SCAN_FILES = 500;
const MAX_FILE_BYTES = 256 * 1024;
const SOURCE_EXTENSIONS = new Set([
  '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs',
  '.py', '.go', '.rs', '.java', '.kt', '.cs', '.rb', '.php',
  '.json', '.yml', '.yaml', '.toml', '.ini', '.conf', '.xml', '.sh',
]);

export const securityScanInputSchema = z.object({
  maxFindings: z.number().int().min(1).max(200).default(50),
});

export const securitySecretScanInputSchema = z.object({
  maxFindings: z.number().int().min(1).max(200).default(50),
});

export const securityFindingSchema = z.object({
  ruleId: z.string(),
  severity: z.enum(['high', 'medium', 'low']),
  path: z.string(),
  line: z.number().int().positive(),
  message: z.string(),
  redactedPreview: z.string(),
});

export const securityScanOutputSchema = z.object({
  findings: z.array(securityFindingSchema),
  scannedFiles: z.number().int().nonnegative(),
  truncated: z.boolean(),
});

export const workspaceDebugFailureOutputSchema = z.object({
  summary: z.string(),
  likelyCauses: z.array(z.string()),
  locations: z.array(z.object({
    file: z.string(),
    line: z.number().int().nullable(),
    message: z.string(),
  })),
  branch: z.string(),
  dirtyFiles: z.array(z.string()),
  recentCommits: z.array(z.object({
    hash: z.string(),
    date: z.string(),
    author: z.string(),
    subject: z.string(),
  })),
});

interface ScanRule {
  readonly id: string;
  readonly severity: 'high' | 'medium' | 'low';
  readonly pattern: RegExp;
  readonly message: string;
}

const STATIC_SECURITY_RULES: readonly ScanRule[] = [
  { id: 'js-eval', severity: 'high', pattern: /\beval\s*\(/, message: 'Dynamic eval() execution can introduce code injection.' },
  { id: 'js-new-function', severity: 'high', pattern: /\bnew\s+Function\s*\(/, message: 'new Function() compiles dynamic code and may allow code injection.' },
  { id: 'shell-exec', severity: 'medium', pattern: /\b(?:child_process\.)?(?:exec|execSync)\s*\(\s*[`'"]/, message: 'exec/execSync invokes a shell; prefer execFile/spawn with argument arrays.' },
  { id: 'tls-disabled', severity: 'high', pattern: /\brejectUnauthorized\s*:\s*false\b/, message: 'TLS certificate verification is disabled (rejectUnauthorized: false).' },
  { id: 'dom-inner-html', severity: 'medium', pattern: /\.(?:innerHTML|outerHTML)\s*=|dangerouslySetInnerHTML/, message: 'Raw HTML injection sink detected; sanitize untrusted input.' },
  { id: 'weak-hash', severity: 'low', pattern: /createHash\s*\(\s*['"](?:md5|sha1)['"]\s*\)/i, message: 'Weak hash algorithm (md5/sha1) detected; avoid for passwords or security tokens.' },
  { id: 'url-with-creds', severity: 'medium', pattern: /(?:https?|ssh|git):\/\/[^/\s:@]+:[^/\s@]+@/i, message: 'URL appears to embed credentials directly.' },
  { id: 'sql-interp', severity: 'medium', pattern: /\b(?:SELECT|INSERT|UPDATE|DELETE)\b[^;\n]{0,80}\$\{/i, message: 'Possible SQL string interpolation; use parameterized queries.' },
];

const SECRET_RULES: readonly ScanRule[] = [
  { id: 'private-key-header', severity: 'high', pattern: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/, message: 'Private key block detected.' },
  { id: 'github-token', severity: 'high', pattern: /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/, message: 'Possible GitHub access token detected.' },
  { id: 'gitlab-token', severity: 'high', pattern: /\bglpat-[A-Za-z0-9_-]{20,}\b/, message: 'Possible GitLab personal access token detected.' },
  { id: 'aws-access-key', severity: 'high', pattern: /\bAKIA[0-9A-Z]{16}\b/, message: 'Possible AWS access key ID detected.' },
  { id: 'openai-key', severity: 'high', pattern: /\bsk-[A-Za-z0-9_-]{20,}\b/, message: 'Possible API secret key (sk-...) detected.' },
  { id: 'slack-token', severity: 'high', pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/, message: 'Possible Slack token detected.' },
  { id: 'generic-secret-assign', severity: 'medium', pattern: /\b(?:api[_-]?key|secret|password|auth[_-]?token|access[_-]?token)\b\s*[:=]\s*['"][A-Za-z0-9+/=._-]{12,}['"]/i, message: 'Hardcoded secret or credential assignment detected.' },
];

async function collectScannableFiles(workspace: Workspace): Promise<{ files: Array<{ relPath: string; absPath: string }>; truncated: boolean }> {
  const files: Array<{ relPath: string; absPath: string }> = [];
  let truncated = false;

  let rootReal: string;
  try {
    rootReal = await realpath(workspace.root);
  } catch {
    return { files, truncated };
  }

  function isInsideWorkspace(candidate: string): boolean {
    const rel = relative(rootReal, candidate);
    return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
  }

  async function walk(dir: string, depth: number): Promise<void> {
    if (files.length >= MAX_SCAN_FILES || depth > 8) {
      if (files.length >= MAX_SCAN_FILES) truncated = true;
      return;
    }
    let entries;
    try {
      const dirInfo = await lstat(dir);
      if (!dirInfo.isDirectory() || dirInfo.isSymbolicLink()) return;
      const canonicalDir = await realpath(dir);
      if (!isInsideWorkspace(canonicalDir)) return;
      entries = await readdir(canonicalDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (files.length >= MAX_SCAN_FILES) {
        truncated = true;
        return;
      }
      if (entry.isSymbolicLink()) continue;
      const candidatePath = join(dir, entry.name);
      let info;
      let absPath: string;
      try {
        info = await lstat(candidatePath);
        if (info.isSymbolicLink()) continue;
        absPath = await realpath(candidatePath);
        if (!isInsideWorkspace(absPath)) continue;
      } catch {
        continue;
      }
      const relPath = relative(rootReal, absPath).split(sep).join('/');
      if (!relPath || isSensitiveRelativePath(relPath)) continue;

      if (info.isDirectory()) {
        if (shouldIgnoreDirectory(entry.name)) continue;
        await walk(absPath, depth + 1);
      } else if (info.isFile()) {
        const ext = extname(entry.name).toLowerCase();
        if (!SOURCE_EXTENSIONS.has(ext)) continue;
        files.push({ relPath, absPath });
      }
    }
  }

  await walk(rootReal, 0);
  return { files, truncated };
}

async function readScannableFile(workspace: Workspace, absPath: string): Promise<string | null> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    const rootReal = await realpath(workspace.root);
    const canonicalPath = await realpath(absPath);
    const rel = relative(rootReal, canonicalPath);
    if (rel !== '' && (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel))) return null;
    const pathInfo = await lstat(absPath);
    if (pathInfo.isSymbolicLink() || !pathInfo.isFile()) return null;
    handle = await open(canonicalPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    const info = await handle.stat();
    if (!info.isFile() || info.size > MAX_FILE_BYTES) return null;
    const currentPath = await realpath(absPath);
    const currentInfo = await lstat(currentPath);
    if (currentPath !== canonicalPath || currentInfo.isSymbolicLink()
      || currentInfo.dev !== info.dev || currentInfo.ino !== info.ino) return null;
    return await handle.readFile({ encoding: 'utf8' });
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function runRules(
  workspace: Workspace,
  rules: readonly ScanRule[],
  maxFindings: number,
) {
  const collected = await collectScannableFiles(workspace);
  const findings: Array<z.infer<typeof securityFindingSchema>> = [];
  let scannedFiles = 0;

  for (const file of collected.files) {
    if (findings.length >= maxFindings) break;
    const content = await readScannableFile(workspace, file.absPath);
    if (content === null) continue;
    scannedFiles += 1;
    const lines = content.split(/\r?\n/);

    for (let i = 0; i < lines.length; i += 1) {
      if (findings.length >= maxFindings) break;
      const line = lines[i] ?? '';
      for (const rule of rules) {
        if (findings.length >= maxFindings) break;
        const match = rule.pattern.exec(line);
        if (!match) continue;
        findings.push({
          ruleId: rule.id,
          severity: rule.severity,
          path: file.relPath,
          line: i + 1,
          message: rule.message,
          redactedPreview: '[source preview omitted]',
        });
      }
    }
  }

  return {
    findings,
    scannedFiles,
    truncated: collected.truncated || findings.length >= maxFindings,
  };
}

export async function runSecurityScan(workspace: Workspace, input: z.infer<typeof securityScanInputSchema>) {
  return runRules(workspace, STATIC_SECURITY_RULES, input.maxFindings);
}

export async function runSecuritySecretScan(workspace: Workspace, input: z.infer<typeof securitySecretScanInputSchema>) {
  return runRules(workspace, SECRET_RULES, input.maxFindings);
}

export async function debugWorkspaceFailure(
  workspace: Workspace,
  input: z.infer<typeof projectAnalyzeFailureInputSchema>,
) {
  const analysis = analyzeProjectFailure(input);
  let branch = 'unknown';
  let dirtyFiles: string[] = [];
  let recentCommits: Array<{ hash: string; date: string; author: string; subject: string }> = [];

  try {
    const status = await getGitStatus(workspace);
    branch = status.branch;
    dirtyFiles = status.entries.slice(0, 20).map((e) => `${e.status.trim() || 'M'} ${e.path}`);
  } catch {
    // Workspace may not be a Git repo
  }

  try {
    const log = await getGitLog(workspace, 5);
    recentCommits = log.commits;
  } catch {
    // Ignore if unavailable
  }

  return {
    summary: analysis.summary,
    likelyCauses: analysis.likelyCauses,
    locations: analysis.locations,
    branch,
    dirtyFiles,
    recentCommits,
  };
}
