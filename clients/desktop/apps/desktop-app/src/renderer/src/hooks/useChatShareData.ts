import {
  artifactInventoryScope,
  observeArtifactSkills,
} from '@/stores/agentArtifactInventoryStore';
import { useEffect, useSyncExternalStore } from 'react';
import { isGuestAccount } from '@canopy/desktop-shared/lib/guest-account';
import {
  CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT,
  CANOPY_CLOUD_SERVER_ID,
} from '@canopy/desktop-shared/constants/canopy-cloud';
import type { InvocableInventoryEntry } from '@canopy/desktop-shared/types';
import type { InstalledSkillInfo } from '@canopy/desktop-shared/types/skills';
import type { MarketplaceInfo } from '@canopy/execution-engine/types/plugins';
import type { SharedPluginSummary } from '@canopy/protocol/plugins';
import { isCanopyCloudConnected } from '@/lib/canopy-cloud';
import {
  buildInvocableMentionIndex,
  type InvocableMentionIndex,
} from '@/lib/invocableMentionIndex';
import { SHARED_PLUGINS_CHANGED_EVENT } from './useSharedMarketplaceShares';

const SKILLS_CHANGED_EVENT = 'canopy:skills-changed';

export interface ChatShareData {
  installedSkills: readonly InstalledSkillInfo[] | null;
  marketplaces: readonly MarketplaceInfo[] | null;
  localSettled: boolean;
  skillsSettled: boolean;
  marketplacesSettled: boolean;
  skillAudienceReady: boolean;
  sharedPlugins: readonly SharedPluginSummary[] | null;
  accountId: string | null;
  inventoryEntries: readonly InvocableInventoryEntry[] | null;
  mentionIndex: InvocableMentionIndex | null;
}

const EMPTY: ChatShareData = {
  installedSkills: null,
  marketplaces: null,
  localSettled: false,
  skillsSettled: false,
  marketplacesSettled: false,
  skillAudienceReady: false,
  sharedPlugins: null,
  accountId: null,
  inventoryEntries: null,
  mentionIndex: null,
};

let state: ChatShareData = EMPTY;
const listeners = new Set<() => void>();
let shareStarted = false;
let inventoryStarted = false;
let unsubscribeEvents: (() => void) | null = null;
let localLoad: Promise<void> | null = null;
let localGeneration = 0;
let inventoryLoad: Promise<void> | null = null;
let inventoryGeneration = 0;
let inventorySignature = '';
let audienceLoad: Promise<void> | null = null;
let audienceFailed = false;
let audienceGeneration = 0;

function setState(patch: Partial<ChatShareData>): void {
  state = { ...state, ...patch };
  for (const listener of Array.from(listeners)) listener();
}

function loadLocal(): Promise<void> {
  if (localLoad) return localLoad;
  const generation = ++localGeneration;
  const artifactScope = artifactInventoryScope();
  observeArtifactSkills(null);
  const run = (async (): Promise<void> => {
    await Promise.all([
      window.skills
        .loadSkills()
        .catch(() => null)
        .then((skills) => {
          if (generation !== localGeneration) return;
          const loaded = skills?.success && skills.data ? skills.data : null;
          observeArtifactSkills(loaded, artifactScope);
          setState({
            installedSkills: loaded,
            skillsSettled: true,
            skillAudienceReady: loaded !== null,
          });
        }),
      window.plugins
        .loadMarketplacesCacheOnly()
        .catch(() => null)
        .then((marketplaces) => {
          if (generation !== localGeneration) return;
          setState({
            marketplaces:
              marketplaces?.success && marketplaces.data
                ? marketplaces.data.marketplaces
                : null,
            marketplacesSettled: true,
          });
        }),
    ]);
    if (generation !== localGeneration) return;
    setState({ localSettled: true });
  })();
  const tracked: Promise<void> = run.finally(() => {
    if (localLoad === tracked) localLoad = null;
  });
  localLoad = tracked;
  return tracked;
}

function loadInventory(): Promise<void> {
  if (inventoryLoad) return inventoryLoad;
  const generation = ++inventoryGeneration;
  const run = (async (): Promise<void> => {
    if (!window.invocableInventory) return;
    const result = await window.invocableInventory
      .list({ providerType: null })
      .catch(() => null);
    if (generation !== inventoryGeneration) return;
    if (!result?.success || !result.data) return;
    if (result.data.rebuilding && result.data.entries.length === 0) return;
    const signature = JSON.stringify(result.data.entries);
    if (signature === inventorySignature && state.inventoryEntries) return;
    inventorySignature = signature;
    setState({
      inventoryEntries: result.data.entries,
      mentionIndex: buildInvocableMentionIndex(result.data.entries),
    });
  })();
  const tracked: Promise<void> = run.finally(() => {
    if (inventoryLoad === tracked) inventoryLoad = null;
  });
  inventoryLoad = tracked;
  return tracked;
}

function loadAudience(): Promise<void> {
  if (audienceLoad) return audienceLoad;
  audienceFailed = false;
  const generation = audienceGeneration;
  const run = (async (): Promise<void> => {
    let accountResolved = false;
    try {
      const account = await window.api.loadCanopyCloudAccount();
      if (generation !== audienceGeneration) return;
      accountResolved = true;
      const accountId =
        isCanopyCloudConnected(account) && !isGuestAccount(account)
          ? (account.account?.id ?? null)
          : null;
      if (accountId === null) {
        audienceFailed =
          (account.hasApiKey && !isGuestAccount(account)) ||
          (account.read !== undefined && account.read !== 'ok');
        setState({ accountId: null, sharedPlugins: null });
        return;
      }
      setState({ accountId });
      const result = await window.plugins.listShared({
        serverId: CANOPY_CLOUD_SERVER_ID,
      });
      if (generation !== audienceGeneration) return;
      audienceFailed = !result.success || !result.data;
      setState({
        accountId,
        sharedPlugins: result.success && result.data ? result.data.data : null,
      });
    } catch {
      if (generation !== audienceGeneration) return;
      audienceFailed = true;
      setState({
        sharedPlugins: null,
        ...(!accountResolved ? { accountId: null } : {}),
      });
    }
  })();
  const tracked: Promise<void> = run.finally(() => {
    if (audienceLoad === tracked) audienceLoad = null;
  });
  audienceLoad = tracked;
  return tracked;
}

function refreshLocal(): void {
  if (!shareStarted) return;
  localLoad = null;
  setState({
    localSettled: false,
    skillsSettled: false,
    marketplacesSettled: false,
    skillAudienceReady: false,
  });
  void loadLocal();
}

function refreshInventory(): void {
  if (!inventoryStarted) return;
  inventoryLoad = null;
  void loadInventory();
}

export function refreshChatShareAudience(): void {
  if (!shareStarted) return;
  audienceGeneration += 1;
  audienceLoad = null;
  setState({ sharedPlugins: null });
  void loadAudience();
}

export function refreshChatShareData(): void {
  refreshLocal();
  refreshChatShareAudience();
}

function handleIdentityChanged(): void {
  if (!shareStarted) return;
  audienceGeneration += 1;
  audienceLoad = null;
  setState({
    accountId: null,
    sharedPlugins: null,
    skillAudienceReady: false,
    installedSkills:
      state.installedSkills?.map((skill) => {
        const local = { ...skill };
        delete local.remote;
        return local;
      }) ?? null,
  });
  void loadAudience();
  refreshLocal();
}

function handleInventoryChanged(): void {
  refreshInventory();
  refreshLocal();
}

function subscribeEvents(): void {
  if (unsubscribeEvents) return;
  const unsubscribeInventory = window.invocableInventory?.onChanged(
    handleInventoryChanged,
  );
  window.addEventListener(
    SHARED_PLUGINS_CHANGED_EVENT,
    refreshChatShareAudience,
  );
  window.addEventListener(
    CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT,
    handleIdentityChanged,
  );
  window.addEventListener(SKILLS_CHANGED_EVENT, refreshLocal);
  unsubscribeEvents = (): void => {
    unsubscribeInventory?.();
    window.removeEventListener(
      SHARED_PLUGINS_CHANGED_EVENT,
      refreshChatShareAudience,
    );
    window.removeEventListener(
      CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT,
      handleIdentityChanged,
    );
    window.removeEventListener(SKILLS_CHANGED_EVENT, refreshLocal);
  };
}

function startShareData(): void {
  if (shareStarted) {
    if (
      !localLoad &&
      state.localSettled &&
      (state.installedSkills === null || state.marketplaces === null)
    )
      refreshLocal();
    if (audienceFailed && !audienceLoad) void loadAudience();
    return;
  }
  shareStarted = true;
  subscribeEvents();
  void loadLocal();
  void loadAudience();
}

function startInventory(): void {
  if (inventoryStarted) return;
  inventoryStarted = true;
  subscribeEvents();
  void loadInventory();
}

export async function loadChatShareLocalData(
  kind?: 'skill' | 'plugin',
): Promise<ChatShareData> {
  startShareData();
  const ready = (): boolean =>
    kind === 'skill'
      ? state.skillsSettled
      : kind === 'plugin'
        ? state.marketplacesSettled
        : state.localSettled;
  if (!ready())
    await new Promise<void>((resolve) => {
      const unsubscribe = subscribe(() => {
        if (!ready()) return;
        unsubscribe();
        resolve();
      });
      if (ready()) {
        unsubscribe();
        resolve();
      }
    });
  return state;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return (): void => {
    listeners.delete(listener);
  };
}

function getSnapshot(): ChatShareData {
  return state;
}

export function useChatShareData(
  active: boolean,
  retryKey?: string,
): ChatShareData {
  useEffect(() => {
    if (active) startShareData();
  }, [active, retryKey]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

function getMentionIndexSnapshot(): InvocableMentionIndex | null {
  return state.mentionIndex;
}

export function useChatMentionIndex(): InvocableMentionIndex | null {
  useEffect(() => {
    startInventory();
  }, []);
  return useSyncExternalStore(
    subscribe,
    getMentionIndexSnapshot,
    getMentionIndexSnapshot,
  );
}
