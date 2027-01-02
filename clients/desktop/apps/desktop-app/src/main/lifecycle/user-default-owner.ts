import { app } from 'electron';
import { ensureProcessUserDefaultOwner } from '@canopy/core-platform/default-owner';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { selectElectronOwnedChildAddon } from '../w5-commit-log/confinement-addon';

ensureProcessUserDefaultOwner(hostOperatingSystem(), () =>
  selectElectronOwnedChildAddon(app.isPackaged),
);
