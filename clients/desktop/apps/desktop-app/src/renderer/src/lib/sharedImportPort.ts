import type { SharedImportPort } from '@canopy/desktop-shared/lib/shared-import/port';
import { organizationProjectsAvailable } from '@/hooks/useCanopyOrgProjectsEnabled';

export function sharedSkillReceiptsEnforced(): boolean {
  return organizationProjectsAvailable();
}

export function rendererSharedImportPort(): SharedImportPort {
  return {
    skills: window.skills,
    plugins: {
      loadMarketplaces: (...args) => window.plugins.loadMarketplaces(...args),
      loadMarketplacesCacheOnly: (...args) =>
        window.plugins.loadMarketplacesCacheOnly(...args),
      refreshMarketplaces: (...args) =>
        window.plugins.refreshMarketplaces(...args),
      addMarketplace: (...args) => window.plugins.addMarketplace(...args),
      installBuiltInPlugin: (...args) =>
        window.plugins.installBuiltInPlugin(...args),
      installSharedPlugin: (ref, marketplaceId, pluginName, sourceUrl) =>
        window.plugins.installPlugin(marketplaceId, pluginName, sourceUrl, ref),
    },
    receiptsEnforced: sharedSkillReceiptsEnforced,
  };
}
