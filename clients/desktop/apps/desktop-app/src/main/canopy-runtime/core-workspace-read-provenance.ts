import type { CoreWorkspaceReadProvenance as SharedReadProvenance } from '@canopy/core-runtime/node/workspace/core-workspace-read-provenance';
import type { W5ReadViewUncapturedReason } from '../lib/w5-read-view';

export {
  coreWorkspaceResourceKey,
  type CoreWorkspaceReadFilter,
} from '@canopy/core-runtime/node/workspace/core-workspace-projection';
export { publishableRevisions } from '@canopy/core-runtime/node/workspace/core-workspace-read-provenance';

export type CoreWorkspaceReadProvenance =
  SharedReadProvenance<W5ReadViewUncapturedReason>;
