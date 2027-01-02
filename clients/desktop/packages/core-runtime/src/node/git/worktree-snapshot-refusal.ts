import { homedir } from 'node:os';
import { sep } from 'node:path';
export const GIT_CAPTURE_CONFLICTS = 'GIT_CAPTURE_CONFLICTS';
export const GIT_CAPTURE_INTENT_TO_ADD = 'GIT_CAPTURE_INTENT_TO_ADD';
export const GIT_CAPTURE_DIRTY_SUBMODULE = 'GIT_CAPTURE_DIRTY_SUBMODULE';
export const GIT_CAPTURE_NESTED_REPOSITORY = 'GIT_CAPTURE_NESTED_REPOSITORY';
export const GIT_CAPTURE_TRANSFORMING_ATTRIBUTE =
  'GIT_CAPTURE_TRANSFORMING_ATTRIBUTE';
export const GIT_CAPTURE_EXTERNAL_TRANSFORMING_ATTRIBUTE =
  'GIT_CAPTURE_EXTERNAL_TRANSFORMING_ATTRIBUTE';

export const WORKTREE_SNAPSHOT_REFUSAL_CODES: ReadonlySet<string> = new Set([
  GIT_CAPTURE_CONFLICTS,
  GIT_CAPTURE_INTENT_TO_ADD,
  GIT_CAPTURE_DIRTY_SUBMODULE,
  GIT_CAPTURE_NESTED_REPOSITORY,
  GIT_CAPTURE_TRANSFORMING_ATTRIBUTE,
  GIT_CAPTURE_EXTERNAL_TRANSFORMING_ATTRIBUTE,
]);

export type WorktreeSnapshotRefusalCode =
  | typeof GIT_CAPTURE_CONFLICTS
  | typeof GIT_CAPTURE_INTENT_TO_ADD
  | typeof GIT_CAPTURE_DIRTY_SUBMODULE
  | typeof GIT_CAPTURE_NESTED_REPOSITORY
  | typeof GIT_CAPTURE_TRANSFORMING_ATTRIBUTE
  | typeof GIT_CAPTURE_EXTERNAL_TRANSFORMING_ATTRIBUTE;

export type WorktreeSnapshotRefusalError = Error & {
  code: WorktreeSnapshotRefusalCode;
};

export function worktreeSnapshotRefusal(
  code: WorktreeSnapshotRefusalCode,
  message: string,
): WorktreeSnapshotRefusalError {
  return Object.assign(new Error(message), { code });
}

export function isWorktreeSnapshotRefusalError(
  error: unknown,
): error is WorktreeSnapshotRefusalError {
  if (!(error instanceof Error)) return false;
  const code: unknown = Reflect.get(error, 'code');
  return typeof code === 'string' && WORKTREE_SNAPSHOT_REFUSAL_CODES.has(code);
}

const PATH_SUFFIXED_REFUSAL = /^(Cannot (?:archive|restore) [^:\n]*): [\s\S]*$/;
const WINDOWS_PATH = /(?:\\\\[^\\\s]+\\[^\s]*|\b[A-Za-z]:[\\/][^\s]*)/g;
const POSIX_PATH = /(?:^|(?<=[\s'"(=]))(?:~|\.{1,2})?\/[^\s'")]*/g;

export function redactWorktreeSnapshotRefusalMessage(message: string): string {
  return message
    .replace(PATH_SUFFIXED_REFUSAL, '$1: <path>')
    .replace(WINDOWS_PATH, '<path>')
    .replace(POSIX_PATH, '<path>');
}

const refusalGitExecutables = new WeakMap<Error, string>();

export function rememberRefusalGitExecutable(
  error: Error,
  executable: string,
): void {
  refusalGitExecutables.set(error, executable);
}

function homeRelative(path: string): string {
  const home = homedir();
  return home && (path === home || path.startsWith(`${home}${sep}`))
    ? `~${path.slice(home.length)}`
    : path;
}

export function worktreeSnapshotRefusalDiagnostic(error: unknown):
  | {
      code: WorktreeSnapshotRefusalCode;
      message: string;
      gitExecutable: string | null;
    }
  | undefined {
  if (!isWorktreeSnapshotRefusalError(error)) return undefined;
  const executable = refusalGitExecutables.get(error);
  return {
    code: error.code,
    message: redactWorktreeSnapshotRefusalMessage(error.message),
    gitExecutable: executable === undefined ? null : homeRelative(executable),
  };
}
