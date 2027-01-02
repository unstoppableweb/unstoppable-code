import type { ChangedFileInfo } from '@canopy/desktop-shared/types';
import {
  parseGitNameStatusZ,
  parseGitNumstatZ,
  parseGitPathListZ,
  parseGitUnmergedZ,
  type GitChangeSetSample,
  type GitReadOutcome,
} from '@canopy/core-runtime/node/git';
import { buildChangedFilesList, buildCommittedFilesList } from './git';
import {
  estimateUntrackedChanges,
  type UntrackedChange,
} from './untracked-line-estimate';
import { LEGACY_MAX_OUTPUT_BYTES, quoteGitPath } from './git-quote';

export function gitRenameDisplayName(from: string, to: string): string {
  const quotedFrom = quoteGitPath(from);
  const quotedTo = quoteGitPath(to);
  if (quotedFrom !== from || quotedTo !== to)
    return `${quotedFrom} => ${quotedTo}`;
  let prefix = 0;
  for (
    let index = 0;
    index < from.length && index < to.length && from[index] === to[index];
    index += 1
  )
    if (from[index] === '/') prefix = index + 1;
  let suffix = 0;
  const floor = prefix - (prefix > 0 ? 1 : 0);
  for (
    let fromIndex = from.length, toIndex = to.length;
    floor <= fromIndex &&
    floor <= toIndex &&
    from.charAt(fromIndex) === to.charAt(toIndex);
    fromIndex -= 1, toIndex -= 1
  )
    if (from[fromIndex] === '/') suffix = from.length - fromIndex;
  const fromMiddle = Math.max(from.length - prefix - suffix, 0);
  const toMiddle = Math.max(to.length - prefix - suffix, 0);
  const middle = `${from.slice(prefix, prefix + fromMiddle)} => ${to.slice(prefix, prefix + toMiddle)}`;
  return prefix + suffix === 0
    ? middle
    : `${from.slice(0, prefix)}{${middle}}${from.slice(from.length - suffix)}`;
}

export function legacyOutput(
  outcome: GitReadOutcome | null,
  lines: (stdout: string) => string[],
): string {
  if (!outcome?.ok) return '';
  const rows = lines(outcome.stdout);
  const text = rows.length === 0 ? '' : `${rows.join('\n')}\n`;
  if (Buffer.byteLength(text) > LEGACY_MAX_OUTPUT_BYTES) return '';
  return text.trim();
}

function nameStatusLines(stdout: string): string[] {
  return parseGitNameStatusZ(stdout).map((record) =>
    record.previousPath === undefined
      ? `${record.code}\t${quoteGitPath(record.path)}`
      : `${record.code}\t${quoteGitPath(record.previousPath)}\t${quoteGitPath(record.path)}`,
  );
}

function numstatLines(stdout: string): string[] {
  return parseGitNumstatZ(stdout).map(
    (record) =>
      `${record.added}\t${record.deleted}\t${
        record.previousPath === undefined
          ? quoteGitPath(record.path)
          : gitRenameDisplayName(record.previousPath, record.path)
      }`,
  );
}

export function legacyEstimate(
  sample: GitChangeSetSample,
): typeof estimateUntrackedChanges {
  const estimated =
    sample.untracked?.ok === true
      ? parseGitPathListZ(sample.untracked.stdout).slice(
          0,
          sample.untrackedEstimates.length,
        )
      : [];
  return (root, files): Promise<UntrackedChange[]> =>
    files.length === estimated.length &&
    files.every((file, index) => file === estimated[index])
      ? Promise.resolve(
          sample.untrackedEstimates.map((estimate) => ({ ...estimate })),
        )
      : estimateUntrackedChanges(root, files);
}

export function legacyUncommittedFiles(
  repoPath: string,
  sample: GitChangeSetSample,
): Promise<ChangedFileInfo[]> {
  return buildChangedFilesList(
    repoPath,
    {
      statusOutput: legacyOutput(sample.nameStatus, nameStatusLines),
      numstatOutput: legacyOutput(sample.numstat, numstatLines),
      untrackedOutput: legacyOutput(sample.untracked, (stdout) =>
        parseGitPathListZ(stdout).map((path) => quoteGitPath(path)),
      ),
      unmergedOutput: legacyOutput(sample.unmerged, (stdout) =>
        parseGitUnmergedZ(stdout).map(
          (record) => `${record.entry}\t${quoteGitPath(record.path)}`,
        ),
      ),
    },
    legacyEstimate(sample),
  );
}

export function legacyCommittedFiles(
  sample: GitChangeSetSample,
): ChangedFileInfo[] {
  return buildCommittedFilesList(
    legacyOutput(sample.nameStatus, nameStatusLines),
    legacyOutput(sample.numstat, numstatLines),
  );
}
