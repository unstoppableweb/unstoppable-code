'use client';

import { useMemo } from 'react';
import { CLOUD_ID_PREFIX } from '@/lib/canopy-client/workspaces-canopy-client';
import { cloudExternalIdOf } from '@/lib/cloud-client/cloud-snapshot';
import {
  useCloudChatTaskRows,
  useCloudSubagentRoots,
} from '@/lib/cloud-client/agent-tasks/use-cloud-subagent-data';
import type { CloudChatTaskRowsEntry } from '@/lib/cloud-client/agent-tasks/cloud-subagent-store';
import {
  cloudSubagentInputsFrom,
  type RemoteControlCloudSubagentInputs,
} from '@/lib/remote-control/cloud-subagent-inputs';
import { selectWorktreeChatSummaries } from '../remote-control-chat-selectors';
import type { RemoteControlSessionShellState } from '../remote-control-types';
import type { RemoteControlSidebarTarget } from '../remote-control-target-types';

export interface CloudSubagentInputs {
  readonly inputs: RemoteControlCloudSubagentInputs | undefined;
  readonly rootTaskRows: CloudChatTaskRowsEntry | undefined;
}

export function useCloudSubagentInputs(input: {
  readonly state: RemoteControlSessionShellState;
  readonly target: Extract<RemoteControlSidebarTarget, { kind: 'worktree' }>;
  readonly rootChatId: string | undefined;
  readonly isVisible: boolean;
}): CloudSubagentInputs {
  const { workspaceLocalId, worktreeLocalId } = input.target;
  const isCloud = workspaceLocalId.startsWith(CLOUD_ID_PREFIX);
  const roots = useCloudSubagentRoots({
    worktreeExternalId: isCloud
      ? cloudExternalIdOf(worktreeLocalId)
      : undefined,
    enabled: isCloud && input.isVisible,
  });
  const supported = roots?.status === 'ready';
  const rootTaskRows = useCloudChatTaskRows({
    chatExternalId:
      supported && input.rootChatId !== undefined
        ? cloudExternalIdOf(input.rootChatId)
        : undefined,
    enabled: supported && input.isVisible,
  });
  const openKey = isCloud
    ? selectWorktreeChatSummaries(input.state, worktreeLocalId)
        .filter((summary) => summary.workspaceLocalId === workspaceLocalId)
        .map((summary) => summary.chatId)
        .join('\u0000')
    : '';
  const inputs = useMemo(
    () =>
      supported
        ? cloudSubagentInputsFrom({
            roots: roots.roots,
            openChatIds: new Set(openKey === '' ? [] : openKey.split('\u0000')),
            rootChatId: input.rootChatId,
            rootTaskRows,
          })
        : undefined,
    [supported, roots, openKey, input.rootChatId, rootTaskRows],
  );
  return { inputs, rootTaskRows: supported ? rootTaskRows : undefined };
}
