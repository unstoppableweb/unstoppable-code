import { CANOPY_SERVER_CAPABILITIES } from '@canopy/protocol/canopy-server';

import { serverCapabilities } from '@/hosted/registry';

const withheld: ReadonlySet<string> = new Set(serverCapabilities.withheld);
export const CANOPY_CAPABILITIES = CANOPY_SERVER_CAPABILITIES.filter(
  (capability) => !withheld.has(capability),
);

export { REQUIRED_CANOPY_SERVER_CAPABILITIES } from '@canopy/protocol/canopy-server';

export type {
  CanopyAccountResponse,
  CanopyServerAccountInfo,
} from '@canopy/protocol/canopy-server';
export type {
  CanopyOrganizationSummary as OrganizationApiItem,
  CanopyTeamSummary as OrganizationTeamApiItem,
} from '@canopy/protocol/pipelines';
