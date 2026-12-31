import type { SharedImportPort } from '@canopy/desktop-shared/lib/shared-import/port';
import { organizationProjectsAvailable } from '@/hooks/useCanopyOrgProjectsEnabled';

/** Whether scoped skill installs are receipt-bound (context enforcement). */
export function sharedSkillReceiptsEnforced(): boolean {
  return organizationProjectsAvailable();
}

/** The window's preload APIs, read when an import runs. */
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
      // Naming the share's ref is what makes main install it strictly.
      installSharedPlugin: (ref, marketplaceId, pluginName, sourceUrl) =>
        window.plugins.installPlugin(marketplaceId, pluginName, sourceUrl, ref),
    },
    receiptsEnforced: sharedSkillReceiptsEnforced,
  };
}
