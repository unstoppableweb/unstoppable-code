import { useCallback, useMemo } from 'react';
import { requestMcpRemovalRepair } from '@canopy/ui-app/capability';
import {
  useInstalledItemStatuses,
  type InstalledItemMutationOutcome,
  type InstalledItemSnapshotState,
  type InstalledItemStatusController,
  type InstalledItemStatusSource,
} from '@canopy/ui-shared';
import type { InstalledItemUninstallTarget } from '@canopy/protocol/installed-items';
import { withIpcErrorMessage } from '@/lib/ipcErrorMessage';
import { uninstallDesktopInstalledItem } from '@/lib/desktopMcpSignIn';
import { SKILLS_CHANGED_EVENT } from '@/lib/skillsChanged';
import { useCanopyOrgProjectsEnabled } from '@/hooks/useCanopyOrgProjectsEnabled';
import { useFeatureFlagsStore } from '@/stores/featureFlagsStore';
import {
  useWorkspaceContext,
  useWorkspaceContextStore,
} from '@/stores/workspaceContextStore';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';

// Stable across renders: the page memoizes its entries on this state.
const LOADING: InstalledItemSnapshotState = { kind: 'loading' };

function assertCurrentSource(sourceKey: string): void {
  const current = useWorkspaceContextStore.getState();
  const scoped = useFeatureFlagsStore
    .getState()
    .isEnabled(CLIENT_FEATURE_FLAGS.canopyOrgProjectsEnabled.key);
  if (
    current.pendingSwitches > 0 ||
    JSON.stringify([
      scoped ? current.state.context : null,
      scoped ? current.mainAccountEpoch : current.accountEpoch,
    ]) !== sourceKey
  )
    throw new Error(
      'The workspace scope changed while the status operation was pending.',
    );
}

/**
 * Desktop transport for installed-item status (CAN-4255): the preload
 * `installedItems` bridge, refetched on its change event and on the renderer
 * skills-changed event, which a renderer-initiated install (a shared skill,
 * CAN-5309) fires without `installed-items:changed`. Absent in renderer
 * contexts without the bridge, where status renders read-only.
 */
export function desktopInstalledItemSource(
  context: WorkspaceContext | undefined,
  workspaceRevision: number | undefined,
  accountEpoch: number,
  sourceKey: string,
): InstalledItemStatusSource | null {
  const api = typeof window === 'undefined' ? undefined : window.installedItems;
  if (!api) return null;
  return {
    listStatus: async () => {
      assertCurrentSource(sourceKey);
      return context === undefined
        ? api.listStatus()
        : api.listStatus({
            context,
            expectedWorkspaceRevision: workspaceRevision,
            expectedAccountEpoch: accountEpoch,
          });
    },
    setStatus: async (request) => {
      assertCurrentSource(sourceKey);
      return api.setStatus(
        context === undefined
          ? request
          : {
              ...request,
              context,
              expectedWorkspaceRevision: workspaceRevision,
              expectedAccountEpoch: accountEpoch,
            },
      );
    },
    // A rejection main recorded keeps its record on the error the shared hook
    // keeps as the outcome's `cause`, so the removal confirmation does not
    // record it again.
    uninstall: (request) =>
      withIpcErrorMessage(() => {
        assertCurrentSource(sourceKey);
        return uninstallDesktopInstalledItem(
          context === undefined
            ? request
            : {
                ...request,
                context,
                expectedWorkspaceRevision: workspaceRevision,
                expectedAccountEpoch: accountEpoch,
              },
        );
      }),
    subscribe: (refresh) => {
      const onChange = (): void => {
        void refresh();
      };
      const unsubscribe = api.onChanged(onChange);
      const unsubscribePreferences =
        window.api?.onPreferencesChanged?.(onChange);
      // A plain preferences save (new global selections, for example) only
      // broadcasts the synced preferences, so Active must reread on it too.
      const unsubscribeSynced = window.api?.onPreferencesSynced?.(() =>
        onChange(),
      );
      const onSkillsChanged = (): void => onChange();
      window.addEventListener(SKILLS_CHANGED_EVENT, onSkillsChanged);
      // A membership-only update can change what main reports in the same
      // scope; current rows stay while the shared hook re-reads. A scope
      // switch replaces the source instead (see below).
      const unsubscribeContext = useWorkspaceContextStore.subscribe(
        (state, previous) => {
          if (state.appliedGeneration !== previous.appliedGeneration)
            onChange();
        },
      );
      return () => {
        unsubscribeContext();
        window.removeEventListener(SKILLS_CHANGED_EVENT, onSkillsChanged);
        unsubscribe();
        unsubscribePreferences?.();
        unsubscribeSynced?.();
      };
    },
  };
}

/**
 * `enabled: false` skips the read while the surface is hidden; the provider
 * enumeration behind it is not free.
 */
export function useDesktopInstalledItemStatuses(
  enabled = true,
): InstalledItemStatusController & { readonly sourceKey: string | null } {
  // One stable source per applied scope while enabled, so the shared hook
  // loads once and then follows change events. The store's context changes
  // only after main applies a switch, so the new source's read reports the
  // new scope, and the shared hook hides the previous scope's rows until it
  // lands (CAN-7860).
  const context = useWorkspaceContext();
  const scoped = useCanopyOrgProjectsEnabled();
  const hydrated = useWorkspaceContextStore((store) => store.hydrated);
  const pending = useWorkspaceContextStore(
    (store) => store.pendingSwitches > 0,
  );
  const accountEpoch = useWorkspaceContextStore((store) => store.accountEpoch);
  const mainAccountEpoch = useWorkspaceContextStore(
    (store) => store.mainAccountEpoch,
  );
  const workspaceRevision = useWorkspaceContextStore(
    (store) => store.state.revision,
  );
  const requestContext = scoped ? context : undefined;
  const requestAccountEpoch = scoped ? mainAccountEpoch : accountEpoch;
  const loading =
    pending || (scoped && (!hydrated || requestAccountEpoch === null));
  const sourceKey =
    enabled && !loading
      ? JSON.stringify([requestContext ?? null, requestAccountEpoch])
      : null;
  const source = useMemo(
    () =>
      sourceKey === null || requestAccountEpoch === null
        ? null
        : desktopInstalledItemSource(
            requestContext,
            scoped ? workspaceRevision : undefined,
            requestAccountEpoch,
            sourceKey,
          ),
    [requestAccountEpoch, requestContext, scoped, sourceKey, workspaceRevision],
  );
  const controller = useInstalledItemStatuses(
    source,
    'Status is unavailable in this window.',
  );
  const { uninstall: uninstallItem } = controller;
  // A device server's failed Delete opens Repair, as deleteDesktopMcpTarget
  // does. A server already gone hands off to its cleanup notice instead.
  // No scope recheck: a refusal landing after a switch only reveals and
  // prefills Repair. Revisit if Repair ever acts without Check and confirm.
  const uninstall = useCallback(
    async (
      target: InstalledItemUninstallTarget,
    ): Promise<InstalledItemMutationOutcome> => {
      const outcome = await uninstallItem(target);
      if (
        target.kind === 'mcp-server' &&
        !outcome.ok &&
        outcome.cleanupIncomplete !== true
      )
        requestMcpRemovalRepair(target.serverId);
      return outcome;
    },
    [uninstallItem],
  );
  return {
    ...controller,
    uninstall,
    sourceKey,
    state: enabled && loading ? LOADING : controller.state,
  };
}
