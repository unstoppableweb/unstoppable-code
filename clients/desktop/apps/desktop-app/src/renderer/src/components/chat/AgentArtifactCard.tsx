import {
  memo,
  useCallback,
  useMemo,
  useRef,
  type JSX,
  type ReactElement,
} from 'react';
import {
  CAPABILITY_TILE_CELL_CLASS,
  useCapabilityTileLayout,
  CapabilityTile,
  capabilityTileModel,
  HoverCard,
  ShareActionButton,
  type CapabilityTileAction,
  type CapabilityTileReceipt,
  type HoverCardTriggerProps,
} from '@canopy/ui-shared/components';
import { getDocument } from '@canopy/ui-shared/panels';
import { useChatShareData } from '@/hooks/useChatShareData';
import { shareTargetForInstalledSkill } from '@/lib/invocableShareTarget';
import { chatFailurePlace } from '@/stores/actionFailureStore';
import {
  requestShare,
  useShareHostAvailable,
} from '@/stores/shareRequestStore';
import { AgentArtifactTooltip } from './AgentArtifactTooltip';
import {
  openAgentArtifactNavigation,
  raiseCardFailure,
} from './agent-artifact-navigation';
import {
  readAgentArtifactAvailability,
  useAgentArtifactLiveState,
} from './useAgentArtifactLiveState';

interface AgentArtifactCardProps {
  receipt: CapabilityTileReceipt;
  chatTarget?: { projectId: string; worktreeId: string; chatId: string };
}

export const AgentArtifactCard = memo(function AgentArtifactCard({
  receipt,
  chatTarget,
}: AgentArtifactCardProps): JSX.Element {
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const liveState = useAgentArtifactLiveState(receipt);
  const model = useMemo(
    () => capabilityTileModel(receipt, liveState),
    [liveState, receipt],
  );
  const activate = useCallback((): void => {
    const origin = chatTarget && chatFailurePlace(chatTarget);
    if (readAgentArtifactAvailability(receipt) === 'removed') {
      raiseCardFailure(origin, {
        source: 'chat-card-removed',
        message: `${receipt.name} is no longer available.`,
      });
      return;
    }
    void openAgentArtifactNavigation(receipt.navigationTarget, origin);
  }, [chatTarget, receipt]);
  const action = useMemo(
    (): CapabilityTileAction => ({ kind: 'action', onActivate: activate }),
    [activate],
  );
  const installedSkill =
    receipt.kind === 'skill' &&
    receipt.source === 'installed' &&
    receipt.sourceId &&
    receipt.installedName
      ? { sourceId: receipt.sourceId, name: receipt.installedName }
      : null;
  const hostAvailable = useShareHostAvailable();
  const shareData = useChatShareData(installedSkill !== null && hostAvailable);
  const installedSourceId = installedSkill?.sourceId;
  const installedName = installedSkill?.name;
  const pipelineShareTarget =
    receipt.kind === 'pipeline' ? (receipt.shareTarget ?? null) : null;
  const shareTarget = useMemo(
    () =>
      !hostAvailable
        ? null
        : pipelineShareTarget
          ? pipelineShareTarget
          : installedSourceId && installedName
            ? shareTargetForInstalledSkill(
                installedSourceId,
                installedName,
                shareData.installedSkills,
              )
            : null,
    [
      hostAvailable,
      installedName,
      installedSourceId,
      pipelineShareTarget,
      shareData.installedSkills,
    ],
  );
  const row = useCapabilityTileLayout() === 'row';
  const wrapTrigger = useCallback(
    (trigger: ReactElement<HoverCardTriggerProps>): JSX.Element => (
      <HoverCard
        content={<AgentArtifactTooltip receipt={receipt} model={model} />}
        triggerWrapperClassName={
          row
            ? 'flex min-w-0 flex-1'
            : 'h-full w-full supports-[grid-template-rows:subgrid]:row-span-2 supports-[grid-template-rows:subgrid]:grid supports-[grid-template-rows:subgrid]:grid-rows-subgrid'
        }
      >
        {trigger}
      </HoverCard>
    ),
    [model, receipt, row],
  );
  return (
    <div
      ref={wrapperRef}
      className={row ? 'min-w-0' : CAPABILITY_TILE_CELL_CLASS}
    >
      <CapabilityTile
        model={model}
        action={action}
        testId={`agent-artifact-${receipt.kind}`}
        wrapTrigger={wrapTrigger}
        statusTooltip={false}
        accessory={
          shareTarget && !model.removed ? (
            <ShareActionButton
              placement="row"
              ariaLabel={`Share ${receipt.name}`}
              dataTestId="agent-artifact-share"
              onClick={() => {
                requestShare(shareTarget, {
                  source: 'artifact_card',
                  ownerDocument: getDocument(wrapperRef.current),
                });
              }}
            />
          ) : undefined
        }
      />
    </div>
  );
});
