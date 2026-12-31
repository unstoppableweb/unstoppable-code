import { setSplitLockKeyResolver } from '../services/split-lock-service';

export function useFakeSplitLockKeys(): void {
  let restore: () => void = () => undefined;
  const fakeKey = (workspaceId: string, worktreeId: string): string =>
    `fake-split-lock-key:${workspaceId}\0${worktreeId}`;
  beforeEach(() => {
    restore = setSplitLockKeyResolver({
      key: (workspaceId, worktreeId) =>
        Promise.resolve(fakeKey(workspaceId, worktreeId)),
      keySync: fakeKey,
    });
  });
  afterEach(() => {
    restore();
  });
}
