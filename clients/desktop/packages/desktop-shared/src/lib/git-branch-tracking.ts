import { AsyncLocalStorage } from 'node:async_hooks';

export interface GitBranchTracking {
  readonly branch: string;
  readonly hasUpstream: boolean;
  readonly aheadOfUpstream: boolean;
  readonly published: boolean;
  readonly behindPublished: boolean | null;
}

interface BranchTrackingReads {
  open: boolean;
  readonly byRepository: Map<string, Promise<GitBranchTracking | null>>;
}

const reads = new AsyncLocalStorage<BranchTrackingReads>();

export function withGitBranchTrackingReads<T>(
  run: () => Promise<T>,
): Promise<T> {
  const store: BranchTrackingReads = { open: true, byRepository: new Map() };
  return reads.run(store, async () => {
    try {
      return await run();
    } finally {
      store.open = false;
    }
  });
}

export function observeGitBranchTracking(
  repoPath: string,
  read: () => Promise<GitBranchTracking | null>,
): Promise<GitBranchTracking | null> {
  const store = reads.getStore();
  if (!store?.open) return Promise.resolve(null);
  const pending = store.byRepository.get(repoPath);
  if (pending) return pending;
  const result = read().catch(() => null);
  store.byRepository.set(repoPath, result);
  return result;
}

export function detachedBranchTracking(): GitBranchTracking {
  return {
    branch: 'HEAD',
    hasUpstream: false,
    aheadOfUpstream: false,
    published: false,
    behindPublished: false,
  };
}

export function branchTrackingArgs(branch: string): string[] {
  return [
    'for-each-ref',
    '--format=%(refname)%00%(upstream)%00%(upstream:track,nobracket)',
    `refs/heads/${branch}`,
    `refs/remotes/origin/${branch}`,
  ];
}

export function parseBranchTracking(
  branch: string,
  stdout: string,
): GitBranchTracking | null {
  const refs = new Map(
    stdout
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [name = '', upstream = '', track = ''] = line.split('\0');
        return [name, { upstream, track: track.trim() }] as const;
      }),
  );
  const local = refs.get(`refs/heads/${branch}`);
  if (!local) return null;
  const { upstream, track } = local;
  if (!/^(?:|gone|ahead \d+|behind \d+|ahead \d+, behind \d+)$/.test(track))
    return null;
  const publishedRef = `refs/remotes/origin/${branch}`;
  const published = refs.has(publishedRef);
  const hasUpstream = upstream !== '' && track !== 'gone';
  return {
    branch,
    hasUpstream,
    aheadOfUpstream: track.startsWith('ahead '),
    published,
    behindPublished: !published
      ? false
      : hasUpstream && upstream === publishedRef
        ? track.includes('behind ')
        : null,
  };
}
