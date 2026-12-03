'use client';
import { Surface } from '@canopy/ui-shared/primitives/Surface';
import { GuestFilesState } from '@canopy/ui-app/guest-files';
import { useGuestGate } from '@/components/guest-gate';
import {
  WORKSPACE_FILE_REFERENCE_KIND,
  workspaceFileReferenceAbsolutePath,
} from '@/lib/cloud/workspace-file-reference';
import {
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type JSX,
  type RefObject,
} from 'react';
import type { RemoteControlChatSummaryEntity } from '@canopy/protocol/remote-control/shell';
import { Button } from '@canopy/ui-shared/components';
import { PlusMediumIcon } from '@canopy/ui-shared/icons/AppIcons';
import {
  WorkspaceFilesCard,
  type WorkspaceFilesCardHost,
} from '@canopy/ui-app/workspace-files';
import { CLOUD_CHAT_CAPABILITIES } from '@/lib/canopy-client/cloud-capabilities';
import {
  CloudWorkspaceFileRequestError,
  subscribeCloudWorkspaceFileUnavailable,
  listCloudWorkspaceFiles,
  downloadCloudWorkspaceFile,
  uploadCloudWorkspaceFile,
  removeCloudWorkspaceFile,
  getCloudWorkspaceFilesMutationRevision,
  subscribeCloudWorkspaceFilesMutations,
  type CloudWorkspaceFile,
  type CloudWorkspaceFilesReconcile,
} from '@/lib/cloud-client/cloud-workspace-files';
import { Heading } from '@canopy/ui-shared/primitives/Heading';
import { WebCoreCloudChatsContext } from '@/components/chat/web-core-cloud-chat-thread';
export interface RemoteControlWorkspaceFilesSectionProps {
  readonly workspaceLocalId: string | undefined;
  readonly worktreeLocalId: string | undefined;
  readonly selectedChatId: string | undefined;
  readonly chatSummaries: readonly RemoteControlChatSummaryEntity[];
  readonly uploadTriggerRef?: RefObject<(() => void) | null>;
  readonly onOpenPreview?: (row: CloudWorkspaceFile) => void;
  readonly onCountChange?: (count: number | undefined) => void;
}
export function RemoteControlWorkspaceFilesSection(
  props: RemoteControlWorkspaceFilesSectionProps,
): JSX.Element {
  const guestGate = useGuestGate();
  const { isGuest } = guestGate;
  if (isGuest) {
    return (
      <div
        className="flex flex-col gap-2 text-xs"
        data-testid="remote-control-workspace-files"
      >
        <GuestFilesState
          onSignIn={(): void => {
            guestGate.interceptAttachment();
          }}
        />
      </div>
    );
  }
  return (
    <WorkspaceFilesBody
      key={`${guestGate.accountKey ?? ''}/${props.workspaceLocalId}`}
      {...props}
    />
  );
}
function WorkspaceFilesBody({
  workspaceLocalId,
  selectedChatId,
  chatSummaries,
  uploadTriggerRef,
  onOpenPreview,
  onCountChange,
}: RemoteControlWorkspaceFilesSectionProps): JSX.Element {
  // The list, uploads and removals go over the web core when it is connected
  // (CAN-6108, CAN-6924).
  const webCore = useContext(WebCoreCloudChatsContext)?.connection ?? null;
  const [rows, setRows] = useState<readonly CloudWorkspaceFile[]>([]);
  const [phase, setPhase] = useState<'loading' | 'ready' | 'error'>('loading');
  const [reconcile, setReconcile] =
    useState<CloudWorkspaceFilesReconcile>('not-needed');
  const [attempt, setAttempt] = useState(0);
  const [unavailable, setUnavailable] = useState<ReadonlySet<string>>(
    new Set(),
  );
  const revision = useSyncExternalStore(
    subscribeCloudWorkspaceFilesMutations,
    () => getCloudWorkspaceFilesMutationRevision(workspaceLocalId ?? ''),
    () => 0,
  );
  useEffect(
    () =>
      subscribeCloudWorkspaceFileUnavailable((workspaceId, fileId): void => {
        if (workspaceId === workspaceLocalId?.replace(/^cloud:ws:/, ''))
          setUnavailable((current) => new Set([...current, fileId]));
      }),
    [workspaceLocalId],
  );
  useEffect(() => {
    const controller = new AbortController();
    if (workspaceLocalId === undefined) return;
    void listCloudWorkspaceFiles({
      workspaceId: workspaceLocalId,
      signal: controller.signal,
      webCore,
    })
      .then((result) => {
        if (controller.signal.aborted) return;
        setRows(result.items);
        setReconcile(result.reconcile);
        setPhase('ready');
        setUnavailable(new Set());
        onCountChange?.(result.items.length);
      })
      .catch(() => {
        if (!controller.signal.aborted) setPhase('error');
      });
    return (): void => {
      controller.abort();
    };
  }, [workspaceLocalId, revision, attempt, onCountChange, webCore]);
  useEffect(() => {
    const visible = (): void => {
      if (document.visibilityState === 'visible')
        setAttempt((value) => value + 1);
    };
    document.addEventListener('visibilitychange', visible);
    return (): void =>
      document.removeEventListener('visibilitychange', visible);
  }, []);
  const origin = (row: CloudWorkspaceFile): string => {
    if (row.originAgentSessionId === null) return 'Added to workspace';
    if (row.originChatId === null) return 'From an earlier chat';
    if (selectedChatId === `cloud:${row.originChatId}`) return 'from this chat';
    const chat = chatSummaries.find(
      (candidate) =>
        candidate.chatId === `cloud:${row.originChatId}` &&
        candidate.workspaceLocalId === workspaceLocalId,
    );
    return chat === undefined
      ? 'From an earlier chat'
      : `from ${chat.title || 'an earlier chat'}`;
  };
  const rowOf = (id: string): CloudWorkspaceFile | undefined =>
    rows.find((row) => row.id === id);
  const host: WorkspaceFilesCardHost = {
    write: {
      upload: async (pending, signal): Promise<void> => {
        if (workspaceLocalId === undefined) return;
        await uploadCloudWorkspaceFile({
          workspaceId: workspaceLocalId,
          ...pending,
          signal,
          webCore,
        });
      },
      remove: async (fileId): Promise<void> => {
        if (workspaceLocalId === undefined) return;
        await removeCloudWorkspaceFile({
          workspaceId: workspaceLocalId,
          fileId,
          webCore,
        });
      },
    },
    download: async (fileId, signal): Promise<void> => {
      const row = rowOf(fileId);
      if (row === undefined || workspaceLocalId === undefined) return;
      await downloadCloudWorkspaceFile({
        workspaceId: workspaceLocalId,
        file: row,
        signal,
        webCore,
      });
    },
    describeFailure: (cause) => ({
      message:
        cause instanceof Error
          ? cause.message
          : 'Workspace file request failed.',
      gone:
        cause instanceof CloudWorkspaceFileRequestError &&
        (cause.status === 404 || cause.status === 410),
      conflict:
        cause instanceof CloudWorkspaceFileRequestError && cause.status === 409,
    }),
    onChanged: (): void => setAttempt((value) => value + 1),
    onUnavailable: (fileId): void =>
      setUnavailable((current) => new Set([...current, fileId])),
  };
  return (
    <WorkspaceFilesCard
      phase={phase}
      rows={rows.map((row) => ({
        id: row.id,
        name: row.name,
        meta: `v${row.version.number} · ${origin(row)}`,
        unavailable: unavailable.has(row.id),
        versionId: row.version.id,
      }))}
      onRetry={(): void => setAttempt((value) => value + 1)}
      emptySubtitle="Upload a file here or send an attachment in any chat."
      notice={
        reconcile === 'partial' || reconcile === 'failed' ? (
          <p role="status">
            {reconcile === 'partial'
              ? 'Some shared files are still being recovered.'
              : 'Some shared files could not be recovered. Try again.'}{' '}
            <Button
              type="button"
              variant="link"
              onClick={(): void => setAttempt((value) => value + 1)}
            >
              Try again
            </Button>
          </p>
        ) : null
      }
      capabilities={CLOUD_CHAT_CAPABILITIES}
      host={host}
      {...(uploadTriggerRef === undefined ? {} : { uploadTriggerRef })}
      onOpen={(id): void => {
        const row = rowOf(id);
        if (row !== undefined) onOpenPreview?.(row);
      }}
      {...(selectedChatId === undefined
        ? {}
        : {
            onMention: (id: string): void => {
              const row = rowOf(id);
              if (row === undefined) return;
              document.dispatchEvent(
                new CustomEvent('canopy:insert-file-reference', {
                  detail: {
                    displayPath: row.name,
                    absolutePath: workspaceFileReferenceAbsolutePath(row.id),
                    kind: WORKSPACE_FILE_REFERENCE_KIND,
                    chatId: selectedChatId,
                  },
                }),
              );
            },
          })}
    />
  );
}

/** Workspace-only rail also exists before the first chat is created. */
export function RemoteControlWorkspaceFilesPanel({
  workspaceLocalId,
  chatSummaries,
  onOpenPreview,
}: Pick<
  RemoteControlWorkspaceFilesSectionProps,
  'workspaceLocalId' | 'chatSummaries' | 'onOpenPreview'
>): JSX.Element {
  const uploadTriggerRef = useRef<(() => void) | null>(null);
  const guestGate = useGuestGate();
  return (
    <Surface
      as="aside"
      variant="section"
      boundary="left"
      gap="item"
      padding="compact"
      extent="wide-parent"
      className="relative min-h-0 w-full shrink-0 overflow-auto lg:[width:var(--standalone-workspace-panel-width,25%)]"
      data-testid="remote-control-workspace-files-section"
    >
      <header className="flex items-center justify-between">
        <Heading level={2} variant="title">
          Workspace files
        </Heading>
        <Button
          variant="ghost"
          size="compact"
          iconOnly
          aria-label="Add workspace file"
          data-testid="workspace-files-header-add"
          onClick={(): void => {
            if (guestGate.interceptAttachment()) return;
            uploadTriggerRef.current?.();
          }}
        >
          <PlusMediumIcon />
        </Button>
      </header>
      <RemoteControlWorkspaceFilesSection
        workspaceLocalId={workspaceLocalId}
        worktreeLocalId={workspaceLocalId}
        selectedChatId={undefined}
        chatSummaries={chatSummaries}
        uploadTriggerRef={uploadTriggerRef}
        onOpenPreview={onOpenPreview}
      />
    </Surface>
  );
}
