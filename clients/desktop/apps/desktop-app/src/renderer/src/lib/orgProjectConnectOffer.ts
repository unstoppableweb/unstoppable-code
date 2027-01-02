import type { OrgProjectsStoreState } from '@canopy/app-state';
import { useGitHubConnectOfferStore } from '@/stores/githubConnectOfferStore';

export type OrgProjectSetupStore = {
  getState(): Pick<
    OrgProjectsStoreState,
    'startSetup' | 'setupProgress' | 'accountEpoch'
  >;
  subscribe(listener: () => void): () => void;
};

const GITHUB_NOT_AUTHENTICATED = 'github-not-authenticated';

export async function startOrgProjectSetupWithGitHubOffer(
  store: OrgProjectSetupStore,
  projectId: string,
  destinationRoot: string | undefined,
  options?: { continuation?: boolean },
): Promise<void> {
  const initial = store.getState();
  const baseline = initial.setupProgress[projectId]?.updatedAt ?? '';
  const { accountEpoch } = initial;
  let sawProgress = baseline !== '';
  const unsubscribe = store.subscribe((): void => {
    const state = store.getState();
    const progress = state.setupProgress[projectId];
    if (state.accountEpoch !== accountEpoch || (sawProgress && !progress)) {
      unsubscribe();
      return;
    }
    if (!progress) return;
    sawProgress = true;
    if (progress.updatedAt <= baseline) return;
    if (
      progress.state !== 'ready' &&
      progress.state !== 'failed' &&
      progress.state !== 'cancelled'
    )
      return;
    unsubscribe();
    if (
      progress.state !== 'failed' ||
      progress.errorCode !== GITHUB_NOT_AUTHENTICATED ||
      options?.continuation
    )
      return;
    useGitHubConnectOfferStore.getState().requestOffer({
      kind: 'org-project-setup',
      operationId: crypto.randomUUID(),
      projectId,
      ...(destinationRoot === undefined ? {} : { destinationRoot }),
      accountEpoch,
    });
  });
  try {
    await initial.startSetup(projectId, destinationRoot);
  } catch (error: unknown) {
    unsubscribe();
    throw error;
  }
}
