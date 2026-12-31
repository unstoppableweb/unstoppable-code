import { useCallback, useEffect, useState } from 'react';
import type {
  DesktopBlueprintCatalogEntry,
  DesktopBlueprintCatalogResponse,
} from '@canopy/desktop-shared/types';
import type { WorkspaceTemplateShareSummary } from '@canopy/protocol';

export interface BlueprintCatalogState {
  readonly blueprints: readonly DesktopBlueprintCatalogEntry[];
  readonly sharedTemplates: readonly WorkspaceTemplateShareSummary[];
  readonly loading: boolean;
  readonly unavailable: boolean;
  readonly resolved: boolean;
  readonly refresh: () => void;
}

export function useBlueprintCatalog(enabled: boolean): BlueprintCatalogState {
  const [blueprints, setBlueprints] = useState<
    readonly DesktopBlueprintCatalogEntry[]
  >([]);
  const [sharedTemplates, setSharedTemplates] = useState<
    readonly WorkspaceTemplateShareSummary[]
  >([]);
  const [loading, setLoading] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const [resolved, setResolved] = useState(false);
  const [forceKey, setForceKey] = useState(0);

  useEffect(() => {
    if (!enabled) {
      setLoading(false);
      return;
    }
    let canceled = false;
    setLoading(true);
    const read = async (): Promise<{
      catalog: DesktopBlueprintCatalogResponse;
      shared: readonly WorkspaceTemplateShareSummary[];
    }> => {
      const [catalog, shared, account] = await Promise.all([
        forceKey === 0
          ? window.api.chatProject.listBlueprints()
          : window.api.chatProject.refreshBlueprints(),
        (
          window.api.chatProject.listSharedTemplates?.() ??
          Promise.resolve({ shares: [] })
        ).catch(() => ({ shares: [] })),
        Promise.resolve(window.api.loadCanopyCloudAccount?.())
          .then((account) => account ?? { account: null })
          .catch(() => ({ account: null })),
      ]);
      const viewerId = account.account?.id;
      return {
        catalog,
        shared: shared.shares.filter(
          (item) =>
            item.audience !== 'PUBLIC' && item.createdBy.id !== viewerId,
        ),
      };
    };
    void read()
      .then(({ catalog, shared }) => {
        if (canceled) return;
        setBlueprints(catalog.blueprints);
        setSharedTemplates(shared);
        setUnavailable(
          catalog.available === false &&
            catalog.blueprints.length === 0 &&
            shared.length === 0,
        );
      })
      .catch(() => {
        if (canceled) return;
        setBlueprints([]);
        setSharedTemplates([]);
        setUnavailable(true);
      })
      .finally(() => {
        if (canceled) return;
        setLoading(false);
        setResolved(true);
      });
    return (): void => {
      canceled = true;
    };
  }, [enabled, forceKey]);

  const refresh = useCallback((): void => {
    setForceKey((current) => current + 1);
  }, []);

  return {
    blueprints,
    sharedTemplates,
    loading,
    unavailable,
    resolved,
    refresh,
  };
}
