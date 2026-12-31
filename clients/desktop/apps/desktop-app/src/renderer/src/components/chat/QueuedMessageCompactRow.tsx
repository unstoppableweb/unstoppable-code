import { memo, useMemo, type JSX } from 'react';
import {
  AgentSentTitle,
  useAgentSentReceivingContext,
  queuedMessageHeldElsewhereReason,
  type QueuedMessageHeldOn,
} from '@canopy/ui-shared';
import {
  QUEUED_MESSAGE_BUSY_TOOLTIP,
  QUEUED_MESSAGE_EDITING_TOOLTIP,
  QUEUED_MESSAGE_SENDING_TOOLTIP,
  QueuedMessageReason,
  QueuedMessageRow,
  Stack,
  splitSubagentReference,
  SUBAGENT_REFERENCE_PREFIX,
  type QueuedMessageAttachment,
  type QueuedMessageReorderProps,
} from '@canopy/ui-shared/components';
import { ArrowUpIcon } from '@canopy/ui-shared/icons/AppIcons';
import {
  queuedMessageRetryBlock,
  type QueuedMessageForceKind,
} from '@canopy/ui-shared/lib/queued-message-force';
import type { SettingsHeldChange } from '@canopy/desktop-shared/types';
import { useImagePreviews } from '@/hooks/useSentAttachments';
import {
  getFilenameFromPath,
  PREVIEWABLE_IMAGE_FILENAME,
  VIDEO_FILENAME,
} from '@/lib/file-type';
import type { QueuedChatMessage } from '@/stores/chatStore';
import { QueuedMessageEditFailureBanner } from './QueuedMessageEditFailureBanner';

const NO_PATHS: readonly string[] = [];

function useQueuedAttachments(
  attachmentPaths: readonly string[] | undefined,
): QueuedMessageAttachment[] {
  const paths = attachmentPaths ?? NO_PATHS;
  const imagePaths = useMemo(
    () => paths.filter((path) => PREVIEWABLE_IMAGE_FILENAME.test(path)),
    [paths],
  );
  const previews = useImagePreviews(imagePaths);
  const videoPaths = useMemo(
    () => paths.filter((path) => VIDEO_FILENAME.test(path)),
    [paths],
  );
  const frames = useImagePreviews(videoPaths, { videoFrame: true });
  return useMemo(
    () =>
      paths.map((path): QueuedMessageAttachment => {
        const name = getFilenameFromPath(path);
        if (VIDEO_FILENAME.test(path))
          return {
            key: path,
            kind: 'video',
            name,
            src: frames.get(path) ?? null,
          };
        const preview = previews.get(path);
        if (PREVIEWABLE_IMAGE_FILENAME.test(path) && preview !== null)
          return { key: path, kind: 'image', name, src: preview ?? null };
        return { key: path, kind: 'file', name };
      }),
    [frames, paths, previews],
  );
}

interface QueuedMessageCompactRowProps {
  readonly message: QueuedChatMessage;
  readonly index: number;
  readonly onClear?: (index: number) => void;
  readonly onForce?: (index: number) => void;
  readonly forceKind?: QueuedMessageForceKind;
  readonly onSteer?: (index: number) => void;
  readonly steeringSupported?: boolean;
  readonly settingsHeld?: readonly SettingsHeldChange[];
  readonly onEdit?: (index: number, message: QueuedChatMessage) => void;
  readonly canForce?: boolean;
  readonly anyEditing?: boolean;
  readonly reorder?: QueuedMessageReorderProps;
  readonly surface?: 'tray' | 'drawer';
  readonly heldOn?: QueuedMessageHeldOn;
}

export const QueuedMessageCompactRow = memo(function QueuedMessageCompactRow({
  message,
  index,
  onClear,
  onForce,
  forceKind,
  onSteer,
  steeringSupported = false,
  settingsHeld,
  onEdit,
  canForce = false,
  anyEditing = false,
  reorder,
  surface = 'tray',
  heldOn,
}: QueuedMessageCompactRowProps): JSX.Element {
  const heldElsewhere = queuedMessageHeldElsewhereReason(
    message.waitingReason,
    heldOn,
    surface,
  );
  const receivingContext = useAgentSentReceivingContext();
  const attachments = useQueuedAttachments(message.attachmentPaths);
  const agentSent = message.agentSent ?? message.dispatchOptions?.agentSent;
  const watcherFired =
    message.watcherFired ?? message.dispatchOptions?.watcherFired;
  const text = message.text.startsWith(`${SUBAGENT_REFERENCE_PREFIX} `)
    ? splitSubagentReference(message.text).body
    : message.text;
  const sending = message.pendingSend === true;
  const canEdit =
    !message.editLocked &&
    Boolean(onEdit) &&
    message.queuedHookQueueId === undefined &&
    !anyEditing;
  const reason =
    message.reason ??
    (message.waitingReason !== undefined ? (
      <QueuedMessageReason
        waitingReason={message.waitingReason}
        {...(message.heldRemoteSenderLabel
          ? { senderLabel: message.heldRemoteSenderLabel }
          : {})}
        {...(heldOn ? { heldOn } : {})}
        {...(message.steerRefusal
          ? { steerRefusal: message.steerRefusal }
          : {})}
        layout="inline"
      />
    ) : undefined);
  const retryBlock = queuedMessageRetryBlock(message);
  const waitReason = sending
    ? QUEUED_MESSAGE_SENDING_TOOLTIP
    : anyEditing
      ? QUEUED_MESSAGE_EDITING_TOOLTIP
      : message.forceLocked === true
        ? QUEUED_MESSAGE_BUSY_TOOLTIP
        : undefined;
  const steerReady = Boolean(onSteer) && waitReason === undefined;
  const capabilityChange =
    steeringSupported &&
    !anyEditing &&
    !sending &&
    message.steerBlockedByCapabilityChange === true;
  const steerUnavailableReason =
    steeringSupported && !steerReady && !capabilityChange
      ? (waitReason ?? QUEUED_MESSAGE_BUSY_TOOLTIP)
      : undefined;
  const interruptReady =
    canForce &&
    Boolean(onForce) &&
    waitReason === undefined &&
    heldElsewhere === undefined;
  return (
    <Stack gap="tight">
      <QueuedMessageRow
        data-testid="queued-message-bubble"
        data-queued-message-id={message.hostQueueEntryId}
        text={text}
        watcherFired={watcherFired}
        label={
          agentSent ? (
            <AgentSentTitle
              agentSent={agentSent}
              receivingContext={receivingContext}
              layout="inline"
            />
          ) : undefined
        }
        status={reason}
        attachments={attachments}
        reorder={reorder}
        sending={sending}
        onEdit={canEdit ? (): void => onEdit?.(index, message) : undefined}
        onSteer={steerReady ? (): void => onSteer?.(index) : undefined}
        steerUnavailableReason={steerUnavailableReason}
        steerBlockedByCapabilityChange={capabilityChange}
        settingsHeld={settingsHeld}
        onInterrupt={
          interruptReady && retryBlock === undefined
            ? (): void => onForce?.(index)
            : undefined
        }
        forceKind={heldElsewhere ? 'run-now' : forceKind}
        interruptUnavailableReason={
          heldElsewhere ??
          (onForce && !interruptReady
            ? (waitReason ?? QUEUED_MESSAGE_BUSY_TOOLTIP)
            : undefined)
        }
        sendBlockedReason={
          canForce && !anyEditing && !message.editLocked
            ? retryBlock
            : undefined
        }
        onDelete={onClear ? (): void => onClear(index) : undefined}
        surface={surface}
        interruptIcon={surface === 'drawer' ? ArrowUpIcon : undefined}
      />
      <QueuedMessageEditFailureBanner message={message} />
    </Stack>
  );
});
