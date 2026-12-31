import {
  raiseActionFailure,
  worktreeFailurePlace,
  type ActionFailurePlace,
} from '@/stores/actionFailureStore';
import { STANDALONE_CHAT_PROJECT_ID } from '@canopy/desktop-shared/types';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import type { ExecutionState } from '@canopy/execution-engine/types/pipeline';
import type { PipelineExecutionDetailTarget } from '@/components/activity/details/pipelineDetailTypes';
import { dismissPageLikeViewers } from '@/lib/dismissPageLikeViewers';
import { isRegisteredCoworkWorkspaceId } from '@/lib/cowork-registry';
import { reportRendererConsoleError } from '@/lib/renderer-error-logging';
import { useChatStore } from '@/stores/chatStore';
import { useGitHubStore } from '@/stores/githubStore';
import {
  askNavigationGuard,
  runWithoutNavigationGuard,
  useNavigationStore,
} from '@/stores/navigationStore';
import {
  findPanelByInstanceKey,
  getPanelInstanceKey,
  isAuxPanelLayoutKey,
  type PanelInstanceLocation,
} from '@/stores/panelLayoutStore';
import { openPipelineCompatDetail } from '@/stores/pipelineCompatDetailStore';
import { usePipelineRunsStore } from '@/stores/pipelineRunsStore';
import { requestPipelinePanelReveal } from '@/stores/pipelinePanelUiStore';
import { useProjectsStore } from '@/stores/projectsStore';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';
import {
  placeOrRevealContentPanel,
  type ContentPanelOrigin,
} from './chat-panel-sync';
import { revealPanel } from './panel-reveal';
import { ensureWorktreePanelLayout } from './persistence-bridge';
import { pipelineExecutionPanelSeed } from './pipeline-execution-panel-identity';

export interface PipelineExecutionOwner {
  readonly projectId: string;
  readonly worktreeId: string;
}

export interface OpenPipelineExecutionRequest {
  readonly executionId: string;
  readonly owner?: PipelineExecutionOwner;
  readonly target?: PipelineExecutionDetailTarget;
  readonly origin?: {
    readonly chatTabId?: string;
    readonly fileTabId?: string;
    readonly ownerKey?: string;
  };
}

export type OpenPipelineExecutionErrorCode =
  | 'not_found'
  | 'owner_missing'
  | 'owner_mismatch'
  | 'navigation_failed'
  | 'superseded'
  | 'layout_unavailable';

export type OpenPipelineExecutionResult =
  | {
      readonly status: 'applied';
      readonly ownerKey: string;
      readonly layoutKey: string;
      readonly panelId: string;
      readonly outcome: 'placed' | 'revealed';
    }
  | {
      readonly status: 'ownerless';
      readonly executionId: string;
      readonly reason: 'no-owner' | 'unsupported-owner';
    }
  | {
      readonly status: 'error';
      readonly code: OpenPipelineExecutionErrorCode;
      readonly message: string;
    };

export type PipelineExecutionOwnerKind = 'code' | 'cowork';

export type PipelineExecutionOwnerClassification =
  | PipelineExecutionOwnerKind
  | 'unsupported'
  | 'missing';

export type PipelineExecutionNavigationOutcome =
  | 'shown'
  | 'missing'
  | 'superseded'
  | 'failed';

export interface PipelineExecutionOwnerRecord {
  readonly project_id?: string;
  readonly worktree_id?: string;
}

export interface PipelineExecutionOpenerEnvironment {
  peekExecution?(executionId: string): PipelineExecutionOwnerRecord | null;
  readExecution(executionId: string): Promise<ExecutionState | null>;
  waitForOwnerDirectory?(): Promise<boolean>;
  classifyOwner(
    owner: PipelineExecutionOwner,
  ): PipelineExecutionOwnerClassification;
  navigateToOwner(
    owner: PipelineExecutionOwner,
    kind: PipelineExecutionOwnerKind,
  ): Promise<PipelineExecutionNavigationOutcome>;
  isOwnerShown(
    owner: PipelineExecutionOwner,
    kind: PipelineExecutionOwnerKind,
  ): boolean;
  ensureLayout(ownerKey: string): Promise<void>;
  openCompatibility(
    executionId: string,
    target: PipelineExecutionDetailTarget | undefined,
  ): void;
}

export const PIPELINE_RUN_OPEN_ERROR_MESSAGES: Readonly<
  Record<OpenPipelineExecutionErrorCode, string>
> = {
  not_found: "Couldn't open the run. It may have been deleted.",
  owner_missing:
    "Couldn't open the run. The worktree or task it ran in no longer exists.",
  owner_mismatch:
    "Couldn't open the run. It belongs to a different worktree or task.",
  navigation_failed: "Couldn't open the run. Try again.",
  superseded: 'Another navigation replaced this one.',
  layout_unavailable: "Couldn't open the run. Try again.",
};

function openError(
  code: OpenPipelineExecutionErrorCode,
): OpenPipelineExecutionResult {
  return {
    status: 'error',
    code,
    message: PIPELINE_RUN_OPEN_ERROR_MESSAGES[code],
  };
}

function ownerKeyOf(owner: PipelineExecutionOwner): string {
  return `${owner.projectId}/${owner.worktreeId}`;
}

function ownerOfExecution(
  state: PipelineExecutionOwnerRecord,
): PipelineExecutionOwner | null {
  const projectId = state.project_id?.trim() ?? '';
  const worktreeId = state.worktree_id?.trim() ?? '';
  return projectId.length > 0 && worktreeId.length > 0
    ? { projectId, worktreeId }
    : null;
}

function placementOrigin(
  origin: OpenPipelineExecutionRequest['origin'],
  ownerKey: string,
): ContentPanelOrigin | undefined {
  if (origin === undefined) return undefined;
  if (origin.ownerKey !== undefined && origin.ownerKey !== ownerKey) {
    return undefined;
  }
  if (origin.fileTabId !== undefined) return { fileTabId: origin.fileTabId };
  if (origin.chatTabId !== undefined) return { chatTabId: origin.chatTabId };
  return undefined;
}

function originLocation(
  ownerKey: string,
  origin: ContentPanelOrigin | undefined,
): PanelInstanceLocation | null {
  if (origin?.fileTabId !== undefined) {
    return findPanelByInstanceKey(ownerKey, `file-diff:${origin.fileTabId}`);
  }
  if (origin?.chatTabId !== undefined) {
    return findPanelByInstanceKey(ownerKey, `chat:${origin.chatTabId}`);
  }
  return null;
}

function opensInAuxiliaryWindow(
  ownerKey: string,
  instanceKey: string,
  origin: ContentPanelOrigin | undefined,
): boolean {
  const existing = findPanelByInstanceKey(ownerKey, instanceKey);
  if (existing !== null) return isAuxPanelLayoutKey(existing.layoutKey);
  const location = originLocation(ownerKey, origin);
  return location !== null && isAuxPanelLayoutKey(location.layoutKey);
}

export interface PipelineExecutionOpener {
  open(
    request: OpenPipelineExecutionRequest,
  ): Promise<OpenPipelineExecutionResult>;
}

type ReadOutcome =
  | { readonly kind: 'found'; readonly record: PipelineExecutionOwnerRecord }
  | { readonly kind: 'missing' }
  | { readonly kind: 'failed' };

export function createPipelineExecutionOpener(
  environment: PipelineExecutionOpenerEnvironment,
): PipelineExecutionOpener {
  let intentCounter = 0;
  let latestToken = 0;
  let latestExecutionId: string | null = null;
  let latestPromise: Promise<OpenPipelineExecutionResult> | null = null;
  const reads = new Map<string, Promise<ReadOutcome>>();

  function readOnce(executionId: string): Promise<ReadOutcome> {
    const inFlight = reads.get(executionId);
    if (inFlight !== undefined) return inFlight;
    const promise = environment
      .readExecution(executionId)
      .then(
        (state): ReadOutcome =>
          state === null
            ? { kind: 'missing' }
            : { kind: 'found', record: state },
        (): ReadOutcome => ({ kind: 'failed' }),
      )
      .finally(() => {
        if (reads.get(executionId) === promise) reads.delete(executionId);
      });
    reads.set(executionId, promise);
    return promise;
  }

  function supersededBy(
    token: number,
    executionId: string,
  ): Promise<OpenPipelineExecutionResult> | null {
    if (token === latestToken) return null;
    if (latestExecutionId === executionId && latestPromise !== null) {
      return latestPromise;
    }
    return Promise.resolve(openError('superseded'));
  }

  async function run(
    request: OpenPipelineExecutionRequest,
    token: number,
  ): Promise<OpenPipelineExecutionResult> {
    const { executionId, target } = request;
    const cached = environment.peekExecution?.(executionId) ?? null;
    let record: PipelineExecutionOwnerRecord;
    if (cached !== null) {
      record = cached;
    } else {
      const read = await readOnce(executionId);
      const afterRead = supersededBy(token, executionId);
      if (afterRead !== null) return afterRead;
      if (read.kind === 'failed') return openError('navigation_failed');
      if (read.kind === 'missing') return openError('not_found');
      record = read.record;
    }

    const owner = ownerOfExecution(record);
    if (owner === null) {
      environment.openCompatibility(executionId, target);
      return { status: 'ownerless', executionId, reason: 'no-owner' };
    }
    if (
      request.owner !== undefined &&
      (request.owner.projectId !== owner.projectId ||
        request.owner.worktreeId !== owner.worktreeId)
    ) {
      return openError('owner_mismatch');
    }
    let classification = environment.classifyOwner(owner);
    if (
      classification !== 'unsupported' &&
      environment.waitForOwnerDirectory !== undefined
    ) {
      const hydrated = await environment.waitForOwnerDirectory();
      const afterHydration = supersededBy(token, executionId);
      if (afterHydration !== null) return afterHydration;
      if (!hydrated) return openError('navigation_failed');
      classification = environment.classifyOwner(owner);
    }
    if (classification === 'unsupported') {
      environment.openCompatibility(executionId, target);
      return { status: 'ownerless', executionId, reason: 'unsupported-owner' };
    }
    if (classification === 'missing') return openError('owner_missing');
    const kind: PipelineExecutionOwnerKind = classification;

    const ownerKey = ownerKeyOf(owner);
    const seed = pipelineExecutionPanelSeed(executionId);
    const instanceKey = getPanelInstanceKey(seed);
    const origin = placementOrigin(request.origin, ownerKey);

    if (!opensInAuxiliaryWindow(ownerKey, instanceKey, origin)) {
      let navigated: PipelineExecutionNavigationOutcome;
      try {
        navigated = await environment.navigateToOwner(owner, kind);
      } catch {
        navigated = 'failed';
      }
      const afterNavigation = supersededBy(token, executionId);
      if (afterNavigation !== null) return afterNavigation;
      if (navigated === 'missing') return openError('owner_missing');
      if (navigated === 'superseded') return openError('superseded');
      if (navigated === 'failed') return openError('navigation_failed');
      try {
        await environment.ensureLayout(ownerKey);
      } catch {
        return openError('layout_unavailable');
      }
      const afterLayout = supersededBy(token, executionId);
      if (afterLayout !== null) return afterLayout;
      if (!environment.isOwnerShown(owner, kind)) {
        return openError('superseded');
      }
    }
    if (environment.classifyOwner(owner) === 'missing') {
      return openError('owner_missing');
    }

    const placement = await placeOrRevealContentPanel({
      worktreeKey: ownerKey,
      seed,
      ...(origin !== undefined ? { origin } : {}),
      revealExisting: (location): void => {
        if (token === latestToken) revealPanel(location);
      },
    });
    const afterPlacement = supersededBy(token, executionId);
    if (afterPlacement !== null) return afterPlacement;
    if (placement.outcome === 'unavailable') {
      return openError('layout_unavailable');
    }
    const { location } = placement;
    if (placement.outcome === 'placed') {
      revealPanel(location);
    }
    if (target !== undefined) {
      requestPipelinePanelReveal({
        ownerKey,
        panelId: location.panelId,
        executionId,
        target,
      });
    }
    return {
      status: 'applied',
      ownerKey,
      layoutKey: location.layoutKey,
      panelId: location.panelId,
      outcome: placement.outcome,
    };
  }

  return {
    open(request): Promise<OpenPipelineExecutionResult> {
      intentCounter += 1;
      const token = intentCounter;
      latestToken = token;
      latestExecutionId = request.executionId;
      const promise = run(request, token);
      latestPromise = promise;
      return promise;
    },
  };
}

export const PIPELINE_RUN_OWNER_DIRECTORY_TIMEOUT_MS = 10_000;

export function waitForPipelineExecutionOwnerDirectory(
  timeoutMs: number = PIPELINE_RUN_OWNER_DIRECTORY_TIMEOUT_MS,
): Promise<boolean> {
  if (useProjectsStore.getState().hasHydratedProjects) {
    return Promise.resolve(true);
  }
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const settle = (hydrated: boolean): void => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      unsubscribe();
      resolve(hydrated);
    };
    const timer = window.setTimeout(() => settle(false), timeoutMs);
    const unsubscribe = useProjectsStore.subscribe((state) => {
      if (state.hasHydratedProjects) settle(true);
    });
    if (useProjectsStore.getState().hasHydratedProjects) settle(true);
  });
}

export function classifyPipelineExecutionOwner(
  owner: PipelineExecutionOwner,
): PipelineExecutionOwnerClassification {
  if (
    isBotProjectId(owner.projectId) ||
    owner.projectId === STANDALONE_CHAT_PROJECT_ID
  ) {
    return 'unsupported';
  }
  const { projects } = useProjectsStore.getState();
  const project = projects.find(
    (candidate) => candidate.id === owner.projectId,
  );
  if (
    project?.type === 'cowork' ||
    isRegisteredCoworkWorkspaceId(owner.projectId)
  ) {
    return 'cowork';
  }
  if (project === undefined) return 'missing';
  return project.worktrees.some(
    (worktree) => worktree.uuid === owner.worktreeId,
  )
    ? 'code'
    : 'missing';
}

function isOwnerShown(
  owner: PipelineExecutionOwner,
  kind: PipelineExecutionOwnerKind,
): boolean {
  const activePage = useNavigationStore.getState().activePage;
  if (kind === 'code') {
    const selected = useChatStore.getState().selectedWorktree;
    return (
      activePage === 'main' &&
      selected?.projectId === owner.projectId &&
      selected.worktreeId === owner.worktreeId
    );
  }
  const cowork = useStandaloneChatStore.getState();
  return (
    activePage === 'chat' &&
    cowork.activeChatProjectId === owner.projectId &&
    cowork.activeWorkEntryId === owner.worktreeId
  );
}

export async function navigateToPipelineExecutionOwner(
  owner: PipelineExecutionOwner,
  kind: PipelineExecutionOwnerKind,
): Promise<PipelineExecutionNavigationOutcome> {
  if (!(await askNavigationGuard(kind === 'code' ? 'main' : 'chat'))) {
    return 'superseded';
  }
  dismissPageLikeViewers();
  if (kind === 'code') {
    runWithoutNavigationGuard(() =>
      useNavigationStore.getState().navigate('main'),
    );
    useChatStore.getState().selectWorktree(owner.projectId, owner.worktreeId);
    return isOwnerShown(owner, 'code') ? 'shown' : 'failed';
  }
  const cowork = useStandaloneChatStore.getState();
  try {
    await cowork.openWorkEntryFromSidebar(owner.projectId, owner.worktreeId);
  } catch (error: unknown) {
    reportRendererConsoleError('Opening the pipeline run owner failed', {
      projectId: owner.projectId,
      entryId: owner.worktreeId,
      error,
    });
    return 'missing';
  }
  const after = useStandaloneChatStore.getState();
  if (
    after.activeChatProjectId !== owner.projectId ||
    after.activeWorkEntryId !== owner.worktreeId
  ) {
    return after.activeChatProjectId === owner.projectId &&
      !after.workEntries.some((entry) => entry.id === owner.worktreeId)
      ? 'missing'
      : 'superseded';
  }
  useNavigationStore.getState().navigate('chat');
  return isOwnerShown(owner, 'cowork') ? 'shown' : 'failed';
}

function peekExecution(
  executionId: string,
): PipelineExecutionOwnerRecord | null {
  const { statesById, summaries } = usePipelineRunsStore.getState();
  return (
    statesById[executionId] ??
    summaries.find((summary) => summary.id === executionId) ??
    null
  );
}

async function readExecution(
  executionId: string,
): Promise<ExecutionState | null> {
  const result = await window.pipelines.getExecution(executionId);
  return result.success && result.data ? result.data : null;
}

let defaultOpener: PipelineExecutionOpener | null = null;

function getDefaultOpener(): PipelineExecutionOpener {
  defaultOpener ??= createPipelineExecutionOpener({
    peekExecution,
    readExecution,
    waitForOwnerDirectory: () => waitForPipelineExecutionOwnerDirectory(),
    classifyOwner: classifyPipelineExecutionOwner,
    navigateToOwner: navigateToPipelineExecutionOwner,
    isOwnerShown,
    ensureLayout: ensureWorktreePanelLayout,
    openCompatibility: openPipelineCompatDetail,
  });
  return defaultOpener;
}

export function openPipelineExecutionPanel(
  request: OpenPipelineExecutionRequest,
): Promise<OpenPipelineExecutionResult> {
  return getDefaultOpener().open(request);
}

export async function openPipelineExecutionFromUi(
  request: OpenPipelineExecutionRequest,
): Promise<OpenPipelineExecutionResult> {
  const result = await openPipelineExecutionPanel(request);
  if (result.status !== 'error' || result.code === 'superseded') return result;
  const { origin, owner } = request;
  const place: ActionFailurePlace | undefined =
    origin?.chatTabId !== undefined && origin.ownerKey !== undefined
      ? `chat:${origin.ownerKey}/${origin.chatTabId}`
      : owner?.projectId !== undefined && owner.worktreeId !== undefined
        ? worktreeFailurePlace({
            projectId: owner.projectId,
            worktreeId: owner.worktreeId,
          })
        : undefined;
  if (place !== undefined) {
    raiseActionFailure(place, { source: 'run-open', message: result.message });
  } else {
    useGitHubStore
      .getState()
      .addToast(result.message, 'error', undefined, { category: 'Pipeline' });
  }
  return result;
}
