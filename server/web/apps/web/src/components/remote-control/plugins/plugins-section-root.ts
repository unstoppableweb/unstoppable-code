import { createContext } from 'react';
import type { SidebarSectionRootRegistry } from '@canopy/ui-app/sidebar';

export const PluginsSectionRootContext =
  createContext<SidebarSectionRootRegistry | null>(null);
