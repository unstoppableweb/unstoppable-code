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

/**
 * The window a host serves. It decides both what the host can share and
 * where it finds an artifact project's work owner (CAN-8225), so the two
 * can't be combined wrongly.
 *
 * - `main`: every kind. The owner comes from the window's projects list,
 *   which the main window keeps current through its ownership-change events;
 *   a project it doesn't list keeps the selected navigation context.
 * - `orchestrator`: artifacts only (skills, plugins and pipelines need the
 *   main window's inventory and editors). The window keeps no projects list
 *   and no navigation context, so the owner comes from a read of main's
 *   sidebar items for each request. `projectsLoad` keeps its delivered-items
 *   baseline per sender, so this read never moves the main window's save
 *   baseline, and the Orchestrator window never saves projects. A project the
 *   read doesn't list can't be placed, so the request is released rather
 *   than guessed. Compatibility debt, tracked in CAN-8583: a narrow owner
 *   read (one workspace's `owner`) would avoid running main's sidebar load.
 */
export type ChatShareHostWindow = 'main' | 'orchestrator';

const HOST_SCOPE: Readonly<Record<ChatShareHostWindow, ShareHostScope>> = {
  main: 'all',
  orchestrator: 'artifacts',
};

/** How long the Orchestrator window waits for the owner before giving up. */
const OWNER_READ_TIMEOUT_MS = 10_000;

type ArtifactOwnerRead =
  | { readonly status: 'found'; readonly context: WorkspaceContext }
  | { readonly status: 'unresolved' };

/**
 * One read of main's sidebar items at a time: shares started while one is
 * in flight wait for it instead of starting another load in main. A read
 * older than the timeout is never joined, so one that hangs doesn't hold
 * every later share to its fate.
 */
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
    // The request is released with a toast; the cause is recorded here, but
    // only while someone still waits for it.
    if (isCurrent()) reportClientAppError(error);
    return { status: 'unresolved' };
  } finally {
    window.clearTimeout(timer);
  }
}

/**
 * The artifact's work owner, or undefined to keep the selected navigation
 * context: personal for a Bot workspace, the read's answer in a window that
 * reads it, otherwise the projects list's entry.
 */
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

/** The originating document while its window is still open, else the main one. */
function liveDocument(candidate: Document | undefined): Document {
  if (!candidate || candidate === document) return document;
  const view = candidate.defaultView;
  return view && !view.closed && candidate.body?.isConnected
    ? candidate
    : document;
}

/** Fires once when the lazily loaded dialog has actually mounted. */
function DialogOpened({ onOpened }: { onOpened: () => void }): null {
  const onOpenedRef = useRef(onOpened);
  onOpenedRef.current = onOpened;
  useEffect(() => {
    onOpenedRef.current();
  }, []);
  return null;
}

/** Each request owns its gate, so a replaced request cannot mount a late sign-in prompt. */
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

/**
 * Serves chat-side share requests (CAN-3611): the artifact card, mention
 * details, the activity rail, the usage nudge and the agent action all ask
 * `shareRequestStore`, and this host opens the common skill or plugin dialog.
 *
 * It owns the sign-in gate. The Orchestrator window mounts it with
 * `hostWindow="orchestrator"`: see {@link ChatShareHostWindow}. Every
 * asynchronous step is tied to the request id: a newer request replaces the
 * current one, and a stale gate, load or callback can neither open nor clear
 * its replacement.
 */
export function ChatShareHost({
  hostWindow = 'main',
}: {
  readonly hostWindow?: ChatShareHostWindow;
} = {}): JSX.Element {
  const scope = HOST_SCOPE[hostWindow];
  const request = useShareRequestStore((state) => state.request);
  // An artifact source resolves in main, not against the installed inventory.
  const data = useChatShareData(
    request !== null && request.target.kind !== 'artifact',
  );
  const sharedArtifactsHost = useSharedArtifactsHost();
  // An artifact's work owner (CAN-8225): an org project's public link
  // belongs to its organization.
  const artifactProjectId =
    request?.target.kind === 'artifact'
      ? request.target.source.projectId
      : null;
  // A Bot's workspace has no owning organization (the Bot registry carries
  // none, and org memory treats Bot projects as ownerless): it is the
  // person's own.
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
  // The read is tied to its request: the dialog waits for it, and a read
  // that can't place the project releases the request.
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
  /** The request whose sign-in gate let it through. */
  const [gatePassedId, setGatePassedId] = useState<string | null>(null);
  /** Bumped when the originating window goes away, to re-pick the document. */
  const [, setDocumentEpoch] = useState(0);
  const openedTelemetryId = useRef<string | null>(null);
  const mounted = useRef(false);
  /** Artifact requests whose share the person changed (CAN-8230). */
  const changedArtifactRequests = useRef(new Set<string>());
  /** Artifact requests closed, whose change is reported after the close. */
  const settlingArtifactRequests = useRef(new Set<string>());
  // The Share button that asked, for share panel v2 to anchor to. One ref
  // per button, so the panel isn't re-placed on every render.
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

  // A replaced request's panel goes away without closing, so its change is
  // never reported: forget it (CAN-8241). One that just closed is reported
  // by `finishArtifact` first.
  useEffect(() => {
    for (const id of Array.from(changedArtifactRequests.current))
      if (id !== requestId && !settlingArtifactRequests.current.has(id))
        changedArtifactRequests.current.delete(id);
  }, [requestId]);

  const gatePassed = requestId !== null && gatePassedId === requestId;

  // A pipeline tile's target is a saved-item locator: load the item as it is
  // now, per request, rather than resolving it from the installed inventory.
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

  // A current request that cannot resolve says so once and is released. An
  // inventory that is still loading keeps waiting; one that failed to load
  // cannot resolve either.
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

  // An artifact request needs this window's shared artifact host
  // (CAN-8018). The main and Orchestrator windows both mount one, so a
  // missing one only happens in a window with no dialog to confirm in:
  // release the request there. A host with creation off opens the shared
  // dialog, which says sharing isn't available.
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

  // Fall back to the main window if the pop-out closes, including while the
  // dialog chunk or the inventory is still loading.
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

  // An agent's artifact share (CAN-8230): once the person changed it and
  // closed the panel, ask main to post the outcome and link to the chat.
  // Stopping sharing reports its change right after the close, in the same
  // call, so the report waits for that call to finish.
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
        // The chat isn't told when this fails; the person already has the
        // link in the panel, so the failure is recorded, not shown.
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
    // The dialog portals itself through DialogModal. The pipeline dialog has
    // no pop-out document support; it opens in the main window.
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
            // The dialog stays open on its success notice; Done finishes
            // the request through `onClose`.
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
    // A button gone, or in another window than the dialog, anchors nothing.
    const anchored =
      anchorRef.current?.isConnected === true &&
      anchorRef.current.ownerDocument === target;
    const requestId = request.id;
    // Looks up the source's earlier artifact, then opens the shared dialog on
    // it or on a draft. Nothing is published until the user confirms there.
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
          // Only the current request, or one whose close is being settled:
          // a late change from a replaced panel is never reported.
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
      // The dialog stays open on its success notice; Done finishes the
      // request through `onClose`, which refreshes the chat's share data.
      // Refreshing here would unsettle the inventory this dialog resolves
      // from and remount it without its success notice.
      notifyShareCompleted(request);
    };
    // Keyed by request so a replacement never inherits dialog state; the
    // `dialog-` prefix keeps the key apart from the gate's beside it. The
    // dialog portals itself (DialogModal) into `ownerDocument`, the window
    // the request came from.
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
