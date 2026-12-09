import { BRAND } from '@canopy/brand/current';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { installDelegationHostPorts } from '@canopy/core-runtime/node/chat/delegation/delegation-host-ports';

// Every old-path delegation module imports this one first, so the ports are
// installed before any delegation store access.
installDelegationHostPorts({
  operatingSystem: hostOperatingSystem,
  toolsNamespace: BRAND.tools.namespace,
});
