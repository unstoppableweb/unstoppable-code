import { AsyncLocalStorage } from 'node:async_hooks';

interface GitObservation {
  open: boolean;
  commonDirectories: Map<string, Promise<string>>;
  originUrls: Map<string, Promise<string | null>>;
  branchPresence: Map<string, Promise<boolean>>;
}

const observations = new AsyncLocalStorage<GitObservation>();

export function withGitObservation<T>(read: () => Promise<T>): Promise<T> {
  const observation: GitObservation = {
    open: true,
    commonDirectories: new Map(),
    originUrls: new Map(),
    branchPresence: new Map(),
  };
  return observations.run(observation, async () => {
    try {
      return await read();
    } finally {
      observation.open = false;
    }
  });
}

function currentObservation(): GitObservation | undefined {
  const observation = observations.getStore();
  return observation?.open ? observation : undefined;
}

function once<T>(
  cache: Map<string, Promise<T>> | undefined,
  key: string,
  read: () => Promise<T>,
  retain: (value: T) => boolean,
): Promise<T> {
  if (!cache) return read();
  const pending = cache.get(key);
  if (pending) return pending;
  const result = read().then(
    (value) => {
      if (!retain(value)) cache.delete(key);
      return value;
    },
    (error: unknown) => {
      cache.delete(key);
      throw error;
    },
  );
  cache.set(key, result);
  return result;
}

export function observeGitCommonDirectory(
  repoPath: string,
  read: () => Promise<string>,
): Promise<string> {
  return once(currentObservation()?.commonDirectories, repoPath, read, Boolean);
}

export function observeGitOriginUrl(
  repoPath: string,
  read: () => Promise<string | null>,
): Promise<string | null> {
  return once(currentObservation()?.originUrls, repoPath, read, Boolean);
}

export function observeGitBranchPresence(
  repoPath: string,
  ref: string,
  read: () => Promise<boolean>,
): Promise<boolean> {
  return once(
    currentObservation()?.branchPresence,
    `${repoPath}\0${ref}`,
    read,
    Boolean,
  );
}

export function invalidateObservedGitRefs(): void {
  currentObservation()?.branchPresence.clear();
}
