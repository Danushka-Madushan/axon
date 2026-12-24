import { z } from 'zod';
import { isSensitiveRelativePath } from '../core/policy.js';
import type { Workspace } from '../core/workspace.js';
import { getGitDiff, getGitStagedDiff, getGitStatus } from './git.js';
import { estimateProjectChangeImpact } from './project-intel.js';

export const workspaceReviewChangesOutputSchema = z.object({
  branch: z.string(),
  clean: z.boolean(),
  changedCount: z.number().int().nonnegative(),
  findings: z.array(z.object({
    severity: z.enum(['warning', 'info']),
    category: z.string(),
    path: z.string().nullable(),
    message: z.string(),
  })),
  relatedTests: z.array(z.string()),
  suggestedChecks: z.array(z.string()),
});

export const workspacePrepareCommitOutputSchema = z.object({
  branch: z.string(),
  recommendedStagePaths: z.array(z.string()),
  excludedPaths: z.array(z.string()),
  recommendedChecks: z.array(z.string()),
  suggestedCommitMessage: z.string(),
  readyToCommit: z.boolean(),
  note: z.string(),
});

function scanDiffForFindings(diffText: string): Array<{ severity: 'warning' | 'info'; category: string; path: string | null; message: string }> {
  const findings: Array<{ severity: 'warning' | 'info'; category: string; path: string | null; message: string }> = [];
  let currentFile: string | null = null;

  for (const line of diffText.split(/\r?\n/)) {
    if (findings.length >= 40) break;
    if (line.startsWith('+++ b/')) {
      currentFile = line.slice(6).trim();
      continue;
    }
    if (!line.startsWith('+') || line.startsWith('+++')) continue;
    const added = line.slice(1);

    if (/\b(?:TODO|FIXME|HACK|XXX)\b/.test(added)) {
      findings.push({ severity: 'info', category: 'marker', path: currentFile, message: `Added marker comment: ${added.trim().slice(0, 120)}` });
    }
    if (/\bconsole\.(?:log|debug)\s*\(/.test(added) && currentFile && !currentFile.includes('test')) {
      findings.push({ severity: 'info', category: 'debug-log', path: currentFile, message: 'Added console.log/debug call in non-test file.' });
    }
    if (/\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16})\b/.test(added)) {
      findings.push({ severity: 'warning', category: 'possible-secret', path: currentFile, message: 'Added line matches a known credential/token pattern (redacted).' });
    }
    if (/^(<{7}|={7}|>{7})(?:\s|$)/.test(added)) {
      findings.push({ severity: 'warning', category: 'conflict-marker', path: currentFile, message: 'Unresolved Git conflict marker detected in added line.' });
    }
  }

  return findings;
}

export async function reviewWorkspaceChanges(workspace: Workspace) {
  const [status, unstaged, staged] = await Promise.all([
    getGitStatus(workspace),
    getGitDiff(workspace),
    getGitStagedDiff(workspace),
  ]);

  const changedPaths = status.entries.map((e) => e.path);
  const findings = [
    ...scanDiffForFindings(staged.text),
    ...scanDiffForFindings(unstaged.text),
  ];

  const sourceChanges = changedPaths.filter((p) => /\.(?:ts|tsx|js|jsx|py|go|rs)$/.test(p) && !p.startsWith('tests/') && !/\.(?:test|spec)\./.test(p));
  const testChanges = changedPaths.filter((p) => p.startsWith('tests/') || /\.(?:test|spec)\./.test(p));
  if (sourceChanges.length > 0 && testChanges.length === 0) {
    findings.push({
      severity: 'info',
      category: 'missing-tests',
      path: null,
      message: `${sourceChanges.length} source file(s) changed with no accompanying test changes.`,
    });
  }

  const impact = changedPaths.length > 0
    ? await estimateProjectChangeImpact(workspace, { paths: changedPaths })
    : { relatedTests: [], suggestedChecks: [] };

  return {
    branch: status.branch,
    clean: status.clean,
    changedCount: status.entries.length,
    findings: findings.slice(0, 50),
    relatedTests: impact.relatedTests,
    suggestedChecks: impact.suggestedChecks,
  };
}

export async function prepareWorkspaceCommit(workspace: Workspace) {
  const status = await getGitStatus(workspace);
  const recommendedStagePaths: string[] = [];
  const excludedPaths: string[] = [];

  for (const entry of status.entries) {
    if (isSensitiveRelativePath(entry.path) || /\.(?:log|tmp|bak)$/i.test(entry.path)) {
      excludedPaths.push(entry.path);
    } else {
      recommendedStagePaths.push(entry.path);
    }
  }

  const impact = recommendedStagePaths.length > 0
    ? await estimateProjectChangeImpact(workspace, { paths: recommendedStagePaths })
    : { suggestedChecks: [] };

  const scope = recommendedStagePaths.length === 1
    ? recommendedStagePaths[0]
    : recommendedStagePaths.some((p) => p.startsWith('src/'))
      ? 'src'
      : 'workspace';
  const suggestedCommitMessage = recommendedStagePaths.length === 0
    ? ''
    : `chore(${scope}): update ${recommendedStagePaths.length} file(s)`;

  return {
    branch: status.branch,
    recommendedStagePaths,
    excludedPaths,
    recommendedChecks: impact.suggestedChecks,
    suggestedCommitMessage,
    readyToCommit: recommendedStagePaths.length > 0,
    note: 'Advisory summary only. This action does not stage or commit changes without explicit approval via git_stage/git_commit.',
  };
}
