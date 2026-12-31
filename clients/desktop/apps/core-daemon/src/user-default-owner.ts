import { ensureProcessUserDefaultOwner } from '@canopy/core-platform/default-owner';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { daemonOwnedChildAddon } from './companion-paths';

// CAN-10357: before anything creates a file, so a daemon started on its own
// in an elevated Windows Server session, and every process it starts, gives
// new files to the user. A daemon the app or CLI started inherits their
// owner, so this is then a no-op. `main` reports a failure.
ensureProcessUserDefaultOwner(hostOperatingSystem(), () =>
  daemonOwnedChildAddon(),
);
