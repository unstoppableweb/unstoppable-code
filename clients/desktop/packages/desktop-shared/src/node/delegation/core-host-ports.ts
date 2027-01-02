import { BRAND } from '@canopy/brand/current';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { installDelegationHostPorts } from '@canopy/core-runtime/node/chat/delegation/delegation-host-ports';

installDelegationHostPorts({
  operatingSystem: hostOperatingSystem,
  toolsNamespace: BRAND.tools.namespace,
});
