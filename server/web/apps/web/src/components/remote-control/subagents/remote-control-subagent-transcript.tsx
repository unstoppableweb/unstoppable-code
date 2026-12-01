'use client';

import { Fragment, useContext, type JSX, type ReactNode } from 'react';
import {
  ChatPartView,
  DelegationChildPages,
  TranscriptReadHostContext,
  isStreamBackedDelegation,
} from '@canopy/ui-app';
import {
  SubagentTranscriptRows,
  type SubagentTranscriptContentItem,
} from '@canopy/ui-app/subagents';
import {
  isLiveSubagentStatus,
  SubagentRunDivider,
  type AgentSentReceivingContext,
  type SubagentNode,
} from '@canopy/ui-shared';
import {
  buildRemoteControlSubagentChatTranscript,
  type RemoteControlSubagentChatTranscriptItem,
  type RemoteControlSubagentRunObservation,
} from '@canopy/agent-transcript';
import { BrandLogo } from '@/components/canopy-logo';
import { remoteControlNativeRunObservation } from '@/lib/remote-control/subagent-tree-projection';
import { useBrandOptional } from '@/components/brand-provider';
import type {
  RemoteControlManagedDelegationPart,
  RemoteControlSubagentTreeData,
} from './remote-control-subagent-types';

export interface RemoteControlSubagentTranscriptProps {
  readonly treeData: RemoteControlSubagentTreeData;
  readonly node: SubagentNode;
  readonly receivingContext?: AgentSentReceivingContext;
}

function truncatedNotice(omittedSubBlocks: number): string {
  if (omittedSubBlocks === 0) return "Earlier items aren't available here";
  if (omittedSubBlocks === 1) return "1 earlier item isn't available here";
  return `${omittedSubBlocks} earlier items aren't available here`;
}

function runObservation(
  observation: RemoteControlManagedDelegationPart,
): RemoteControlSubagentRunObservation {
  const prompt = observation.input.prompt;
  const finalText = observation.delegation.finalText;
  return {
    runGeneration: observation.input.runGeneration,
    ...(prompt !== undefined ? { prompt } : {}),
    ...(finalText !== undefined ? { finalText } : {}),
    subBlocks: observation.subBlocks,
    subBlocksTruncated: observation.subBlocksTruncated,
    omittedSubBlocks: observation.omittedSubBlocks,
  };
}

/** Renders one subagent's retained transcript observations. */
export function RemoteControlSubagentTranscript({
  treeData,
  node,
  receivingContext,
}: RemoteControlSubagentTranscriptProps): JSX.Element {
  const brand = useBrandOptional();
  const transcriptHost = useContext(TranscriptReadHostContext);
  const appIcon = brand ? (
    <BrandLogo brand={brand} size={14} aria-hidden={true} />
  ) : undefined;
  const live = isLiveSubagentStatus(node.status);
  const nativePart =
    node.kind === 'claude-native' || node.kind === 'codex-native'
      ? treeData.nativePartsByNodeId?.get(node.id)
      : undefined;
  const latestByRun = new Map<number, RemoteControlManagedDelegationPart>();
  for (const run of treeData.partsByDelegationId.get(node.id) ?? []) {
    latestByRun.set(run.input.runGeneration, run);
  }
  const runs = [...latestByRun.values()].sort(
    (left, right) => left.input.runGeneration - right.input.runGeneration,
  );

  const renderContent = (
    item: SubagentTranscriptContentItem<RemoteControlSubagentChatTranscriptItem>,
  ): ReactNode => {
    if (item.kind === 'truncated') {
      return (
        <p
          data-testid="remote-control-subagent-transcript-truncated"
          className="text-2xs fg-tertiary"
        >
          {truncatedNotice(item.omittedSubBlocks)}
        </p>
      );
    }
    return (
      <ChatPartView
        part={item.part}
        live={live}
        // No per-turn hover scope exists in the subagent transcript.

        {...(appIcon ? { appIcon } : {})}
      />
    );
  };
  const rows = (
    observations: readonly RemoteControlSubagentRunObservation[],
  ) => (
    <SubagentTranscriptRows
      items={
        buildRemoteControlSubagentChatTranscript({
          tree: treeData.tree,
          node,
          runs: observations,
        }).items
      }
      renderContent={renderContent}
      receivingContext={receivingContext}
    />
  );

  if (nativePart) return rows([remoteControlNativeRunObservation(nativePart)]);
  if (runs.length === 0) return rows([]);

  return (
    <>
      {runs.map((run, runIndex) => {
        const streamBacked = isStreamBackedDelegation(
          run.delegation.transcriptStore,
        );
        const observation = runObservation(run);
        return (
          <Fragment key={run.input.runGeneration}>
            {runIndex > 0 ? (
              <SubagentRunDivider runGeneration={run.input.runGeneration} />
            ) : null}
            {streamBacked ? (
              <>
                {rows([
                  {
                    runGeneration: observation.runGeneration,
                    ...(observation.prompt !== undefined
                      ? { prompt: observation.prompt }
                      : {}),
                    subBlocks: [],
                    subBlocksTruncated: false,
                    omittedSubBlocks: 0,
                  },
                ])}
                <DelegationChildPages
                  delegationId={run.delegation.delegationId}
                  runGeneration={run.input.runGeneration}
                  hint={
                    transcriptHost
                      ? {
                          epoch: transcriptHost.epoch,
                          streamRevision: run.delegation.streamRevision,
                        }
                      : undefined
                  }
                />
                {observation.finalText !== undefined ? (
                  <ChatPartView
                    part={{
                      kind: 'text',
                      data: { text: observation.finalText },
                    }}
                    live={live}
                    {...(appIcon ? { appIcon } : {})}
                  />
                ) : null}
              </>
            ) : (
              rows([observation])
            )}
          </Fragment>
        );
      })}
    </>
  );
}
