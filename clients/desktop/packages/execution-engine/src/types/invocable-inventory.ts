import type {
  ChatTabPluginSelections,
  PluginSelectionTombstones,
} from '../execution-types';
import type { IPCResult } from './pipeline';
import type {
  InvocableInventoryProvider,
  InvocableInventoryEntry,
} from '@canopy/agent-transcript/chat-state/invocable-inventory';
export type {
  InvocableInventoryProvider,
  InvocableInventoryKind,
  InvocableInventoryEnableRef,
  InvocableInventoryEntry,
} from '@canopy/agent-transcript/chat-state/invocable-inventory';

export interface InvocableInventoryCache {
  version: 6;
  builtAt: string;
  entries: InvocableInventoryEntry[];
  inheritedFingerprint?: string;
}

export interface ListInvocableInventoryRequest {
  providerType: InvocableInventoryProvider | null;
}

export interface ListInvocableInventoryResponse {
  entries: InvocableInventoryEntry[];
  stale: boolean;
  rebuilding: boolean;
  builtAt?: string;
}

export interface ResolveInvocableSelectionRequest {
  providerType: InvocableInventoryProvider;
  entry: InvocableInventoryEntry;
  selections: ChatTabPluginSelections;
  chatTombstones?: PluginSelectionTombstones;
  projectPath?: string;
}

export interface ResolveInvocableSelectionResponse {
  insertText: string;
  invocationKey: string;
}

export interface InvocableInventoryAPI {
  list(
    request: ListInvocableInventoryRequest,
  ): Promise<IPCResult<ListInvocableInventoryResponse>>;
  refresh(): Promise<IPCResult<ListInvocableInventoryResponse>>;
  resolveSelection(
    request: ResolveInvocableSelectionRequest,
  ): Promise<IPCResult<ResolveInvocableSelectionResponse>>;
  onChanged(callback: () => void): () => void;
}
