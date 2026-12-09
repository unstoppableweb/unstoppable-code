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
    plugins: window.plugins,
    receiptsEnforced: sharedSkillReceiptsEnforced,
  };
}
