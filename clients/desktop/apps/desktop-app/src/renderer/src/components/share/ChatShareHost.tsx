import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
} from 'react';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  refreshChatShareData,
  useChatShareData,
} from '@/hooks/useChatShareData';
import { useShareAction } from '@/hooks/useShareAction';
import {
  SharedArtifactSourceShareDialog,
  useSharedArtifactsHost,
} from '@canopy/ui-app/shared-artifacts';
import { resolveShareTarget } from '@/lib/invocableShareTarget';
import { openAccountSettingsFromRemoteControl } from '@/lib/navigation/remote-control-dialog';
import { trackShareDialogOpen } from '@/lib/shareDialogTelemetry';
import {
  loadPipelineShareTargetDocument,
  type AutomationPipelineDocumentResult,
} from '@/lib/pipelineDocument';
import { workspaceOwnerContext } from '@/lib/automationContextScope';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import { useGitHubStore } from '@/stores/githubStore';
import { useProjectsStore } from '@/stores/projectsStore';
import {
  notifyShareCompleted,
  reportSkillShareNudgeResolution,
  useShareRequestStore,
  type ShareHostScope,
  type ShareRequest,
} from '@/stores/shareRequestStore';

const ShareSkillModal = lazy(() =>
  import('@/components/skills/ShareSkillModal').then((module) => ({
    default: module.ShareSkillModal,
  })),
);
const SharePipelineModal = lazy(() =>
  import('@/components/pipeline/SharePipelineModal').then((module) => ({
    default: module.SharePipelineModal,
  })),
);
const SharePluginModal = lazy(() =>
  import('@/components/plugins/SharePluginModal').then((module) => ({
    default: module.SharePluginModal,
  })),
);

const PERSONAL_WORK_CONTEXT: WorkspaceContext = { kind: 'personal' };

export type ChatShareHostWindow = 'main' | 'orchestrator';

const HOST_SCOPE: Readonly<Record<ChatShareHostWindow, ShareHostScope>> = {
  main: 'all',
  orchestrator: 'artifacts',
};

const OWNER_READ_TIMEOUT_MS = 10_000;

type ArtifactOwnerRead =
  | { readonly status: 'found'; readonly context: WorkspaceContext }
  | { readonly status: 'unresolved' };

let sidebarItemsRead: {
  readonly read: ReturnType<typeof window.api.loadProjects>;
  readonly startedAt: number;
} | null = null;
function readSidebarItems(): ReturnType<typeof window.api.loadProjects> {
  if (
    sidebarItemsRead !== null &&
    Date.now() - sidebarItemsRead.startedAt < OWNER_READ_TIMEOUT_MS
  )
    return sidebarItemsRead.read;
  const read = window.api.loadProjects();
  const slot = { read, startedAt: Date.now() };
  sidebarItemsRead = slot;
  const settle = (): void => {
    if (sidebarItemsRead === slot) sidebarItemsRead = null;
  };
  read.then(settle, settle);
  return read;
}

async function readArtifactOwner(
  projectId: string,
  isCurrent: () => boolean,
): Promise<ArtifactOwnerRead> {
  let timer: number | undefined;
  try {
    const timedOut = new Promise<never>((_, reject) => {
      timer = window.setTimeout(() => {
        reject(new Error('Reading the project owner timed out.'));
      }, OWNER_READ_TIMEOUT_MS);
    });
    const { items } = await Promise.race([readSidebarItems(), timedOut]);
    const project = items.find((item) => item.id === projectId);
    return project === undefined
      ? { status: 'unresolved' }
      : { status: 'found', context: workspaceOwnerContext(project) };
  } catch (error: unknown) {
    if (isCurrent()) reportClientAppError(error);
    return { status: 'unresolved' };
  } finally {
    window.clearTimeout(timer);
  }
}

function resolveArtifactWorkContext({
  isBot,
  readsOwner,
  artifactOwner,
  storeProject,
}: {
  readonly isBot: boolean;
  readonly readsOwner: boolean;
  readonly artifactOwner: ArtifactOwnerRead | null;
  readonly storeProject:
    | Parameters<typeof workspaceOwnerContext>[0]
    | undefined;
}): WorkspaceContext | undefined {
  if (isBot) return PERSONAL_WORK_CONTEXT;
  if (readsOwner)
    return artifactOwner?.status === 'found'
      ? artifactOwner.context
      : undefined;
  return storeProject === undefined
    ? undefined
    : workspaceOwnerContext(storeProject);
}

export const SHARE_TARGET_UNRESOLVED_MESSAGE =
  "Couldn't open sharing for this item.";

function liveDocument(candidate: Document | undefined): Document {
  if (!candidate || candidate === document) return document;
  const view = candidate.defaultView;
  return view && !view.closed && candidate.body?.isConnected
    ? candidate
    : document;
}

function DialogOpened({ onOpened }: { onOpened: () => void }): null {
  const onOpenedRef = useRef(onOpened);
  onOpenedRef.current = onOpened;
  useEffect(() => {
    onOpenedRef.current();
  }, []);
  return null;
}

function ShareRequestGate({
  request,
  onPassed,
}: {
  request: ShareRequest;
  onPassed: (id: string) => void;
}): JSX.Element | null {
  const { share, shareGateModal } = useShareAction();
  const requestId = request.id;
  const requestKind = request.target.kind;
  useEffect(() => {
    let cancelled = false;
    share(
      requestKind,
      () => {
        if (
          cancelled ||
          useShareRequestStore.getState().request?.id !== requestId
        )
          return;
        onPassed(requestId);
      },
      () => {
        if (!cancelled) useShareRequestStore.getState().clearRequest(requestId);
      },
    );
    return (): void => {
      cancelled = true;
    };
  }, [onPassed, requestId, requestKind, share]);
  const gateOpen = shareGateModal !== null;
  const requestedElsewhere =
    request.ownerDocument !== undefined && request.ownerDocument !== document;
  useEffect(() => {
    if (gateOpen && requestedElsewhere) window.focus();
  }, [gateOpen, requestedElsewhere]);
  return shareGateModal;
}

export function ChatShareHost({
  hostWindow = 'main',
}: {
  readonly hostWindow?: ChatShareHostWindow;
} = {}): JSX.Element {
  const scope = HOST_SCOPE[hostWindow];
  const request = useShareRequestStore((state) => state.request);
  const data = useChatShareData(
    request !== null && request.target.kind !== 'artifact',
  );
  const sharedArtifactsHost = useSharedArtifactsHost();
  const artifactProjectId =
    request?.target.kind === 'artifact'
      ? request.target.source.projectId
      : null;
  const artifactIsBot =
    artifactProjectId !== null && isBotProjectId(artifactProjectId);
  const readsOwner =
    hostWindow === 'orchestrator' &&
    artifactProjectId !== null &&
    !artifactIsBot;
  const storeProject = useProjectsStore((state) =>
    hostWindow !== 'main' || artifactProjectId === null
      ? undefined
      : state.projects.find((project) => project.id === artifactProjectId),
  );
  const [ownerRead, setOwnerRead] = useState<{
    readonly requestId: string;
    readonly owner: ArtifactOwnerRead;
  } | null>(null);
  const requestIdForOwner = request?.id ?? null;
  useEffect(() => {
    if (!readsOwner || requestIdForOwner === null || artifactProjectId === null)
      return undefined;
    let current = true;
    void readArtifactOwner(artifactProjectId, () => current).then((owner) => {
      if (current) setOwnerRead({ requestId: requestIdForOwner, owner });
    });
    return (): void => {
      current = false;
    };
  }, [artifactProjectId, readsOwner, requestIdForOwner]);
  const artifactOwner =
    ownerRead !== null && ownerRead.requestId === requestIdForOwner
      ? ownerRead.owner
      : null;
  const artifactOwnerPending = readsOwner && artifactOwner === null;
  const artifactOwnerFailed =
    readsOwner && artifactOwner?.status === 'unresolved';
  const artifactWorkContext = resolveArtifactWorkContext({
    isBot: artifactIsBot,
    readsOwner,
    artifactOwner,
    storeProject,
  });
  const [gatePassedId, setGatePassedId] = useState<string | null>(null);
  const [, setDocumentEpoch] = useState(0);
  const openedTelemetryId = useRef<string | null>(null);
  const mounted = useRef(false);
  const changedArtifactRequests = useRef(new Set<string>());
  const settlingArtifactRequests = useRef(new Set<string>());
  const requestAnchor = request?.anchor ?? null;
  const anchorRef = useMemo(
    () => ({ current: requestAnchor }),
    [requestAnchor],
  );

  useEffect(() => {
    mounted.current = true;
    const unregister = useShareRequestStore.getState().registerHost(scope);
    return (): void => {
      mounted.current = false;
      unregister();
    };
  }, [scope]);

  const requestId = request?.id ?? null;
  const requestKind = request?.target.kind ?? null;

  useEffect(() => {
    for (const id of Array.from(changedArtifactRequests.current))
      if (id !== requestId && !settlingArtifactRequests.current.has(id))
        changedArtifactRequests.current.delete(id);
  }, [requestId]);

  const gatePassed = requestId !== null && gatePassedId === requestId;

  const [pipelineLoad, setPipelineLoad] = useState<{
    requestId: string;
    result: AutomationPipelineDocumentResult;
  } | null>(null);
  const pipelineTarget =
    request && gatePassed && request.target.kind === 'pipeline'
      ? request.target
      : null;
  useEffect(() => {
    if (!pipelineTarget || requestId === null) return undefined;
    let cancelled = false;
    void loadPipelineShareTargetDocument(pipelineTarget).then((result) => {
      if (
        cancelled ||
        !mounted.current ||
        useShareRequestStore.getState().request?.id !== requestId
      )
        return;
      if (result.error !== undefined || !result.data) {
        useShareRequestStore.getState().clearRequest(requestId);
        useGitHubStore
          .getState()
          .addToast(SHARE_TARGET_UNRESOLVED_MESSAGE, 'error', undefined, {
            forceInApp: true,
          });
        return;
      }
      setPipelineLoad({ requestId, result });
    });
    return (): void => {
      cancelled = true;
    };
  }, [pipelineTarget, requestId]);

  const resolution = useMemo(
    () =>
      request &&
      gatePassed &&
      request.target.kind !== 'pipeline' &&
      request.target.kind !== 'artifact'
        ? resolveShareTarget(
            request.target,
            data.skillsSettled ? data.installedSkills : null,
            data.marketplacesSettled ? data.marketplaces : null,
          )
        : null,
    [
      data.installedSkills,
      data.marketplaces,
      data.skillsSettled,
      data.marketplacesSettled,
      gatePassed,
      request,
    ],
  );

  const unresolvable =
    artifactOwnerFailed ||
    (resolution !== null &&
      (resolution.status === 'ineligible' ||
        (resolution.status === 'unknown' &&
          (requestKind === 'skill'
            ? data.skillsSettled
            : data.marketplacesSettled))));
  useEffect(() => {
    if (!unresolvable || requestId === null) return;
    if (useShareRequestStore.getState().request?.id !== requestId) return;
    useShareRequestStore.getState().clearRequest(requestId);
    useGitHubStore
      .getState()
      .addToast(SHARE_TARGET_UNRESOLVED_MESSAGE, 'error', undefined, {
        forceInApp: true,
      });
  }, [requestId, unresolvable]);

  const artifactHostMissing =
    request !== null &&
    gatePassed &&
    request.target.kind === 'artifact' &&
    sharedArtifactsHost === null;
  useEffect(() => {
    if (!artifactHostMissing || requestId === null) return;
    if (useShareRequestStore.getState().request?.id !== requestId) return;
    useShareRequestStore.getState().clearRequest(requestId);
  }, [artifactHostMissing, requestId]);

  const requestDocument = request?.ownerDocument;
  useEffect(() => {
    const view = requestDocument?.defaultView;
    if (!view || requestDocument === document) return;
    const repick = (): void => setDocumentEpoch((epoch) => epoch + 1);
    view.addEventListener('pagehide', repick);
    view.addEventListener('unload', repick);
    return (): void => {
      view.removeEventListener('pagehide', repick);
      view.removeEventListener('unload', repick);
    };
  }, [requestDocument]);

  const finish = useCallback((current: ShareRequest): void => {
    if (
      !mounted.current ||
      useShareRequestStore.getState().request?.id !== current.id
    )
      return;
    useShareRequestStore.getState().clearRequest(current.id);
    refreshChatShareData();
  }, []);

  const handleOpened = useCallback((current: ShareRequest): void => {
    if (
      !mounted.current ||
      useShareRequestStore.getState().request?.id !== current.id
    )
      return;
    if (openedTelemetryId.current === current.id) return;
    openedTelemetryId.current = current.id;
    trackShareDialogOpen(current.target.kind, current.source);
  }, []);

  const finishArtifact = useCallback(
    (current: ShareRequest): void => {
      finish(current);
      const agentShareId =
        current.target.kind === 'artifact'
          ? current.target.agentShareId
          : undefined;
      settlingArtifactRequests.current.add(current.id);
      queueMicrotask((): void => {
        settlingArtifactRequests.current.delete(current.id);
        const changed = changedArtifactRequests.current.delete(current.id);
        if (!changed || agentShareId === undefined) return;
        void window.api.sharedArtifacts
          .agentShareSettled({ agentShareId })
          .then((result) => {
            if (!result.ok)
              reportClientAppError(
                new Error(`Agent share outcome not posted (${result.kind}).`),
              );
          })
          .catch((error: unknown) => {
            reportClientAppError(error);
          });
      });
    },
    [finish],
  );

  const resolveCompletedNudge = useCallback((current: ShareRequest): void => {
    if (
      !current.origin ||
      current.target.kind === 'pipeline' ||
      current.target.kind === 'artifact'
    )
      return;
    reportSkillShareNudgeResolution({
      ...current.origin,
      target: current.target,
      resolution: 'shared',
    });
  }, []);

  let dialog: JSX.Element | null = null;
  const loadedPipeline =
    request && pipelineLoad?.requestId === request.id
      ? pipelineLoad.result
      : null;
  if (request && loadedPipeline?.data) {
    const pipeline = loadedPipeline.data;
    const close = (): void => finish(request);
    dialog = (
      <Suspense key={`dialog-${request.id}`} fallback={null}>
        <DialogOpened onOpened={() => handleOpened(request)} />
        <SharePipelineModal
          pipeline={pipeline.content}
          localPipelineInfo={pipeline.info}
          {...(loadedPipeline.worktree
            ? { worktree: loadedPipeline.worktree }
            : {})}
          onClose={close}
          onOpenAccountSettings={() => {
            close();
            openAccountSettingsFromRemoteControl();
          }}
          onShared={() => {
            if (
              !mounted.current ||
              useShareRequestStore.getState().request?.id !== request.id
            )
              return;
            notifyShareCompleted(request);
          }}
        />
      </Suspense>
    );
  } else if (
    request &&
    gatePassed &&
    request.target.kind === 'artifact' &&
    sharedArtifactsHost !== null &&
    !artifactOwnerPending &&
    !artifactOwnerFailed
  ) {
    const target = liveDocument(request.ownerDocument);
    const ownerDocument = target === document ? undefined : target;
    const anchored =
      anchorRef.current?.isConnected === true &&
      anchorRef.current.ownerDocument === target;
    const requestId = request.id;
    dialog = (
      <SharedArtifactSourceShareDialog
        key={`dialog-${request.id}`}
        host={sharedArtifactsHost}
        source={request.target.source}
        title={request.target.title}
        titleSuggested={request.target.titleSuggested === true}
        {...(artifactWorkContext === undefined
          ? {}
          : { workContext: artifactWorkContext })}
        onClose={() => finishArtifact(request)}
        onOpened={() => handleOpened(request)}
        onShareChanged={() => {
          if (
            useShareRequestStore.getState().request?.id === requestId ||
            settlingArtifactRequests.current.has(requestId)
          )
            changedArtifactRequests.current.add(requestId);
        }}
        {...(anchored ? { anchorRef } : {})}
        {...(ownerDocument ? { ownerDocument } : {})}
      />
    );
  } else if (request && resolution?.status === 'resolved') {
    const resolved = resolution.resolved;
    const target = liveDocument(request.ownerDocument);
    const ownerDocument = target === document ? undefined : target;
    const close = (): void => finish(request);
    const completed = (): void => {
      if (
        !mounted.current ||
        useShareRequestStore.getState().request?.id !== request.id
      )
        return;
      resolveCompletedNudge(request);
      notifyShareCompleted(request);
    };
    dialog = (
      <Suspense key={`dialog-${request.id}`} fallback={null}>
        <DialogOpened onOpened={() => handleOpened(request)} />
        {resolved.kind === 'skill' ? (
          <ShareSkillModal
            skill={resolved.skill}
            onClose={close}
            onOpenAccountSettings={() => {
              close();
              openAccountSettingsFromRemoteControl();
            }}
            onShared={completed}
            {...(ownerDocument ? { ownerDocument } : {})}
          />
        ) : (
          <SharePluginModal
            pluginRef={resolved.pluginRef}
            refKeys={resolved.refKeys}
            name={resolved.displayName}
            description={resolved.description}
            onClose={close}
            onShared={completed}
            {...(ownerDocument ? { ownerDocument } : {})}
          />
        )}
      </Suspense>
    );
  }

  return (
    <>
      {dialog}
      {request ? (
        <ShareRequestGate
          key={request.id}
          request={request}
          onPassed={setGatePassedId}
        />
      ) : null}
    </>
  );
}
