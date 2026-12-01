'use client';

import { useMemo, type JSX, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import {
  ChatVisualHostProvider,
  ManagedDelegationLiveContext,
  type ChatVisualHost,
  type ManagedDelegationLiveState,
} from '@canopy/ui-app';
import type { AgentArtifactNavigationRequest } from '@canopy/protocol/agent-artifacts';
import { normalizeCapabilityHttpsUrl } from '@canopy/protocol/agent-artifacts';
import {
  AgentArtifactTileHostProvider,
  type AgentArtifactTileHost,
} from '@canopy/ui-app/agent-activity';
import type {
  CapabilityTileAction,
  CapabilityTileReceipt,
} from '@canopy/ui-shared/components';
import {
  curatedAutomationDetailPath,
  pluginDetailPath,
  sharedAgentDetailPath,
  sharedAutomationDetailPath,
  sharedBlueprintDetailPath,
  sharedCollectionDetailPath,
  sharedPipelineDetailPath,
  sharedPluginDetailPath,
  sharedSkillDetailPath,
} from '../plugins/plugin-browse-paths';

export const OPEN_ON_DESKTOP_HINT = 'Open on desktop';

/**
 * The web route for a receipt's destination, when one exists. Only shared,
 * marketplace and curated identities map: a desktop-local id is never passed
 * to a route that expects a remote or catalog id.
 */
export function webAgentArtifactPath(
  target: AgentArtifactNavigationRequest,
): string | null {
  switch (target.kind) {
    case 'shared_skill':
      return sharedSkillDetailPath(target.skillId);
    case 'shared_agent':
      return sharedAgentDetailPath(target.agentId);
    case 'pipeline_editor':
      return target.source === 'shared' && target.sharedRemoteId
        ? sharedPipelineDetailPath(target.sharedRemoteId)
        : null;
    case 'capability_entry': {
      const entry = target.entry;
      switch (entry.type) {
        case 'marketplace-plugin':
          return pluginDetailPath(entry.marketplaceId, entry.pluginName);
        case 'shared-plugin':
          return sharedPluginDetailPath(entry.pluginId);
        case 'shared-skill':
          return sharedSkillDetailPath(entry.skillId);
        case 'shared-agent':
          return sharedAgentDetailPath(entry.agentId);
        case 'shared-collection':
          return sharedCollectionDetailPath(entry.collectionId);
        case 'shared-automation':
          return sharedAutomationDetailPath(entry.automationId);
        case 'shared-blueprint':
          return sharedBlueprintDetailPath(entry.blueprintId);
        case 'curated-automation':
          return curatedAutomationDetailPath(entry.key);
        default:
          return null;
      }
    }
    default:
      return null;
  }
}

/** How a tile opens on the web; local-only items point at the desktop. */
export function webAgentArtifactAction(
  receipt: CapabilityTileReceipt,
  onNavigate?: (href: string) => void,
): CapabilityTileAction {
  const target = receipt.navigationTarget;
  if (target.kind === 'external_url') {
    const url = normalizeCapabilityHttpsUrl(target.url);
    return url ? { kind: 'link', href: url, external: true } : { kind: 'none' };
  }
  const path = webAgentArtifactPath(target);
  if (!path) return { kind: 'none', hint: OPEN_ON_DESKTOP_HINT };
  return { kind: 'link', href: path, ...(onNavigate ? { onNavigate } : {}) };
}

/** The web transcript's tile host, routing in-app links client-side. */
export function useWebAgentArtifactTileHost(): AgentArtifactTileHost {
  const router = useRouter();
  return useMemo(
    () => ({
      resolveAction: (receipt): CapabilityTileAction =>
        webAgentArtifactAction(receipt, (href) => router.push(href)),
    }),
    [router],
  );
}

/**
 * The web transcript's per-chat hosts: chat visuals and capability tiles.
 */
export function WebTranscriptHostProviders({
  visualHost,
  managedDelegations = null,
  children,
}: {
  visualHost: ChatVisualHost | null;
  /** A cloud chat's delegates, live (CAN-6303); null keeps each card's own. */
  managedDelegations?: ManagedDelegationLiveState | null;
  children: ReactNode;
}): JSX.Element {
  const tileHost = useWebAgentArtifactTileHost();
  return (
    <ChatVisualHostProvider value={visualHost}>
      <AgentArtifactTileHostProvider host={tileHost}>
        <ManagedDelegationLiveContext.Provider value={managedDelegations}>
          {children}
        </ManagedDelegationLiveContext.Provider>
      </AgentArtifactTileHostProvider>
    </ChatVisualHostProvider>
  );
}
