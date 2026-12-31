import { ensureProcessUserDefaultOwner } from '@canopy/core-platform/default-owner';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { daemonOwnedChildAddon } from './companion-paths';

ensureProcessUserDefaultOwner(hostOperatingSystem(), () =>
  daemonOwnedChildAddon(),
);
