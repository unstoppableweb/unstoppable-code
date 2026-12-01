import { createContext } from 'react';
import type { SidebarSectionRootRegistry } from '@canopy/ui-app/sidebar';

/**
 * Where a page under `PluginsShell` reports its root state, so the current
 * rail row's click on the section root resets it in place instead of
 * remounting it (QA, 2026-10-23). Null outside the shell.
 */
export const PluginsSectionRootContext =
  createContext<SidebarSectionRootRegistry | null>(null);
