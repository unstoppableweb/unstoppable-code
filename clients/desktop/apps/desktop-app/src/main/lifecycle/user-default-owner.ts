import { app } from 'electron';
import { ensureProcessUserDefaultOwner } from '@canopy/core-platform/default-owner';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { selectElectronOwnedChildAddon } from '../w5-commit-log/confinement-addon';

// CAN-10357: before anything creates a file, so an elevated Windows Server
// session gives this process's files, and its children's, to the user.
// The outcome is logged once the daemon host starts.
ensureProcessUserDefaultOwner(hostOperatingSystem(), () =>
  selectElectronOwnedChildAddon(app.isPackaged),
);
