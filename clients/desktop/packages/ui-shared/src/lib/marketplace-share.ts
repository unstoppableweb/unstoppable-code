import type { MarketplaceEntryShareState } from '@canopy/protocol/sharing';
import { MCP_SHARE_BLOCKED_MESSAGE } from '@canopy/protocol/collections';
import type { UnifiedPluginEntry } from './unified-plugin-entry';

export type { MarketplaceEntryShareState } from '@canopy/protocol/sharing';

export type MarketplaceShareAction =
  | { status: 'shareable'; onShare: () => void }
  | { status: 'blocked'; reason: string };

export type MarketplaceEntryShareStates = ReadonlyMap<
  string,
  MarketplaceEntryShareState
>;

export function collectionShareBlockedState(
  entry: Pick<UnifiedPluginEntry, 'kind' | 'components'>,
): MarketplaceEntryShareState | undefined {
  return entry.kind === 'collection' && entry.components.mcpServers > 0
    ? { status: 'blocked', reason: MCP_SHARE_BLOCKED_MESSAGE }
    : undefined;
}

export function marketplaceShareAction(
  state: MarketplaceEntryShareState | undefined,
  onShare: () => void,
): MarketplaceShareAction | undefined {
  if (!state) return undefined;
  return state.status === 'shareable'
    ? { status: 'shareable', onShare }
    : { status: 'blocked', reason: state.reason };
}
