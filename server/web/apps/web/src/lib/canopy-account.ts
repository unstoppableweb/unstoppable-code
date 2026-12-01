import { CANOPY_SERVER_CAPABILITIES } from '@canopy/protocol/canopy-server';

import { serverCapabilities } from '@/hosted/registry';

// Both MCP capabilities are advertised: the connections routes (W2) and the
// proxy route (W3) exist; new work behind them is feature-flag gated per user.
// `ledger-global-v1` is advertised: the mirror stores and serves global Ledger
// scopes (CAN-4545), and its ingest kill switch still pauses every write.
// Capabilities the deployment withholds (the hosted-only OAuth link routes in
// the public build, CAN-7961) are left out.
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
