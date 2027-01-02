declare const GIT_REF_NAME: unique symbol;

export type GitRefName = string & { readonly [GIT_REF_NAME]: true };

const FORBIDDEN_CHARACTERS = new Set([' ', '~', '^', ':', '?', '*', '[', '\\']);

function hasForbiddenCharacter(name: string): boolean {
  for (const character of name) {
    const code = character.charCodeAt(0);
    if (code < 0x20 || code === 0x7f || FORBIDDEN_CHARACTERS.has(character))
      return true;
  }
  return false;
}

function isBranchName(name: string): name is GitRefName {
  if (name === '' || name === 'HEAD') return false;
  if (name.startsWith('-') || name.includes('@{')) return false;
  if (hasForbiddenCharacter(name)) return false;
  if (name.includes('..') || name.endsWith('.')) return false;
  return name
    .split('/')
    .every(
      (component) =>
        component !== '' &&
        !component.startsWith('.') &&
        !component.endsWith('.lock'),
    );
}

export function parseGitBranchName(name: string): GitRefName | null {
  return isBranchName(name) ? name : null;
}

export function assertGitRefName(name: string): asserts name is GitRefName {
  if (!isBranchName(name))
    throw new Error('The branch name is not a valid branch name.');
}

export function originBranchRefspec(branch: GitRefName): string {
  assertGitRefName(branch);
  return `refs/heads/${branch}`;
}

export type InvalidRemoteDefaultSource =
  | 'remote-head'
  | 'origin-head'
  | 'recorded-hint'
  | 'reported-default'
  | 'clone-head';

const invalidRemoteDefaults = new Map<InvalidRemoteDefaultSource, number>();
let invalidRemoteDefaultSink:
  | ((source: InvalidRemoteDefaultSource) => void)
  | undefined;

export function setInvalidRemoteDefaultSink(
  sink: ((source: InvalidRemoteDefaultSource) => void) | undefined,
): void {
  invalidRemoteDefaultSink = sink;
}

export function invalidRemoteDefaultCounts(): ReadonlyMap<
  InvalidRemoteDefaultSource,
  number
> {
  return new Map(invalidRemoteDefaults);
}

export function parseRemoteDefaultBranch(
  name: string,
  source: InvalidRemoteDefaultSource,
): GitRefName | null {
  const branch = parseGitBranchName(name);
  if (branch) return branch;
  invalidRemoteDefaults.set(
    source,
    (invalidRemoteDefaults.get(source) ?? 0) + 1,
  );
  invalidRemoteDefaultSink?.(source);
  return null;
}
