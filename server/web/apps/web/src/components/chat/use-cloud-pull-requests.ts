'use client';

export type {
  CloudPullRequestCreateInput,
  CloudPullRequestPort,
} from '@/lib/cloud-client/cloud-pull-request-requests';

import type {
  RemoteControlPrActionPayload,
  RemoteControlPrMutationResult,
  RemoteControlPrStatus,
  RemoteControlWorktreePrActionsState,
} from '@canopy/protocol/remote-control/shell';
import type {
  RemoteControlPrStatusEntity,
  RemoteControlSessionShellState,
} from '@/components/remote-control/remote-control-types';
import { remoteControlPlannedSteps } from '@canopy/ui-app/pull-request-steps';
import { WORKSPACE_ROOT_REPO_ID } from '@canopy/protocol/ui-labels';
import {
  WORKER_GIT_COMMIT_SCHEMA_REVISION,
  WORKER_GIT_DIFF_SCHEMA_REVISION,
} from '@canopy/protocol/canopy-core';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { cloudPullRequestRefreshScope } from '@/lib/cloud-client/cloud-snapshot';
import type { CloudGitWebCoreTarget } from '@/lib/cloud-client/cloud-worktree-git';
import type { WebCoreConnection } from '@/lib/web-core-client/web-core-connection';
import {
  CloudPullRequestRequestError,
  alignBaseOverWebCore,
  cancelCloudGitOverWebCore,
  chainCloudPullRequestOverWebCore,
  changeCloudPullRequestOverWebCore,
  gitActionOverWebCore,
  refreshCloudPullRequestOverWebCore,
  requestCloudGitCancel,
  requestCloudPullRequest,
  requestCloudPullRequestAction,
  type CloudPullRequestActionResponse,
  type CloudPullRequestActionRoute,
  type CloudPullRequestActionStep,
  type CloudPullRequestCreateInput,
  type CloudPullRequestPort,
  type CloudPullRequestGitStateView,
  type CloudPullRequestViewResponse,
  type CloudPullRequestWebCoreRow,
} from '@/lib/cloud-client/cloud-pull-request-requests';

export interface UseCloudPullRequestsOptions {
  readonly enabled: boolean;
  readonly scopeKey?: string;
  readonly request?: typeof requestCloudPullRequest;
  readonly requestAction?: typeof requestCloudPullRequestAction;
  readonly requestCancel?: typeof requestCloudGitCancel;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
  readonly isMultiRepoWorktree?: (worktreeLocalId: string) => boolean;
  readonly webCore?: { readonly current: WebCoreConnection | null };
  readonly readShell?: () => RemoteControlSessionShellState | null;
}

export interface CloudPullRequestActionView {
  readonly repo: RemoteControlWorktreePrActionsState['repos'][number] | null;
  readonly repos: readonly RemoteControlWorktreePrActionsState['repos'][number][];
  readonly pendingPayload: RemoteControlPrActionPayload | null;
  readonly plannedSteps: readonly (CloudPullRequestActionStep | 'create')[];
  readonly pendingStep: CloudPullRequestActionStep | null;
  readonly operationId: string | null;
  readonly cancellationRequested: boolean;
  readonly error: string | null;
  readonly errorSeq: number;
}

export interface CloudPullRequestsState {
  readonly port: CloudPullRequestPort | undefined;
  readonly prStatuses: Readonly<Record<string, RemoteControlPrStatusEntity>>;
  readonly gitStates: Readonly<
    Record<string, CloudPullRequestGitStateView | null>
  >;
  readonly actionStates: Readonly<Record<string, CloudPullRequestActionView>>;
  onTurnEnded(chatExternalId: string, worktreeLocalId: string): void;
  webCoreGit(
    chatExternalId: string,
    worktreeLocalId: string,
  ): CloudGitWebCoreTarget | null;
}

type ActionRepo = RemoteControlWorktreePrActionsState['repos'][number];

interface Views {
  readonly prStatuses: Readonly<Record<string, RemoteControlPrStatusEntity>>;
  readonly gitStates: Readonly<
    Record<string, CloudPullRequestGitStateView | null>
  >;
  readonly actionStates: Readonly<Record<string, CloudPullRequestActionView>>;
  readonly actionRepos: Readonly<Record<string, readonly ActionRepo[]>>;
}

const EMPTY_VIEWS: Views = {
  prStatuses: {},
  gitStates: {},
  actionStates: {},
  actionRepos: {},
};

function multiRepoTarget(
  repos: readonly ActionRepo[] | undefined,
  repoIds: readonly string[] | undefined,
  multiRepo: boolean,
): {
  readonly repoId: string;
  readonly repo: ActionRepo | undefined;
  readonly root: boolean;
} | null {
  const rootId = repos?.[0]?.repoId ?? WORKSPACE_ROOT_REPO_ID;
  if (!multiRepo && (repos === undefined || repos.length < 2)) return null;
  const repoId = repoIds?.[0] ?? rootId;
  return {
    repoId,
    repo: repos?.find((repo) => repo.repoId === repoId),
    root: repoId === rootId,
  };
}

const IDLE_ACTION_VIEW: CloudPullRequestActionView = {
  repo: null,
  repos: [],
  pendingPayload: null,
  plannedSteps: [],
  pendingStep: null,
  operationId: null,
  cancellationRequested: false,
  error: null,
  errorSeq: 0,
};

const PENDING_RETRY_MS = 3_000;
const PENDING_MAX_RESENDS = 40;
const WEB_CORE_MAX_READS = 240;

class ActionStillRunningError extends Error {
  constructor() {
    super(
      'This is still running in the worktree. Its result shows when it finishes.',
    );
    this.name = 'ActionStillRunningError';
  }
}

function repositoryPayload(
  payload: RemoteControlPrActionPayload,
  repoId: string,
  row: ActionRepo | undefined,
): RemoteControlPrActionPayload {
  const notReady = (): never => {
    throw new CloudPullRequestRequestError('repository-not-ready', null);
  };
  const own = {
    ...payload,
    repoIds: [repoId],
    expectedHeadSha: row?.headSha ?? undefined,
  };
  switch (own.action) {
    case 'create_auto':
      return {
        ...own,
        expectedBaseBranch: row?.baseBranch ?? notReady(),
        expectedHeadBranch: row?.headBranch ?? notReady(),
      };
    case 'merge':
      return {
        ...own,
        expectedHeadSha: row?.prHeadSha ?? undefined,
        expectedPrNumber: row?.status?.number ?? notReady(),
        expectedBaseBranch: row?.status?.baseRefName ?? notReady(),
        expectedHeadBranch: row?.headBranch ?? notReady(),
      };
    default:
      return own;
  }
}

function isCancelled(error: unknown): boolean {
  return (
    error instanceof CloudPullRequestRequestError && error.code === 'cancelled'
  );
}

function actionFailureCopy(error: unknown): string {
  return error instanceof CloudPullRequestRequestError ||
    error instanceof ActionStillRunningError
    ? error.message
    : "Couldn't update the pull request. Try again.";
}

function runFailureCopy(
  result: RemoteControlPrMutationResult,
  ran: number,
): string {
  const [only] = result.failedRepos;
  if (ran === 1 && only !== undefined) return only.error;
  return result.failedRepos
    .map((repo) => `${repo.repoName}: ${repo.error}`)
    .join(' ');
}

function withActionState(
  views: Views,
  worktreeLocalId: string,
  patch: Partial<CloudPullRequestActionView>,
): Views {
  const current = views.actionStates[worktreeLocalId] ?? IDLE_ACTION_VIEW;
  return {
    ...views,
    actionStates: {
      ...views.actionStates,
      [worktreeLocalId]: { ...current, ...patch },
    },
  };
}

function newIdempotencyKey(): string {
  return globalThis.crypto.randomUUID();
}

function actionRequest(
  payload: RemoteControlPrActionPayload,
  git: Pick<CloudPullRequestGitStateView, 'branch' | 'headSha'> | null,
  prNumber: number | null | undefined,
): { route: CloudPullRequestActionRoute; body: Record<string, unknown> } {
  const headSha = payload.expectedHeadSha ?? git?.headSha ?? null;
  const branch = git?.branch ?? null;
  const pinned = (): Record<string, unknown> => {
    if (headSha === null || branch === null) {
      throw new CloudPullRequestRequestError('repository-not-ready', null);
    }
    return {
      idempotencyKey: newIdempotencyKey(),
      expectedBranch: branch,
      expectedHeadSha: headSha,
    };
  };
  switch (payload.action) {
    case 'commit':
      return {
        route: 'pr/action',
        body: {
          action: 'commit',
          ...pinned(),
          push: payload.push === true,
          pullFirst: payload.pullFirst === true,
          ...(typeof payload.commitMessage === 'string' &&
          payload.commitMessage.trim() !== ''
            ? { message: payload.commitMessage }
            : {}),
        },
      };
    case 'push':
    case 'pull':
      return { route: `git/${payload.action}`, body: pinned() };
    case 'create_auto':
      if (headSha === null) {
        throw new CloudPullRequestRequestError('repository-not-ready', null);
      }
      return {
        route: 'pr/action',
        body: {
          action: 'create_auto',
          idempotencyKey: newIdempotencyKey(),
          expectedBaseBranch: payload.expectedBaseBranch,
          expectedHeadBranch: payload.expectedHeadBranch,
          expectedHeadSha: headSha,
        },
      };
    case 'merge':
      if (headSha === null) {
        throw new CloudPullRequestRequestError('repository-not-ready', null);
      }
      return {
        route: 'pr/action',
        body: {
          action: 'merge',
          expectedPrNumber: payload.expectedPrNumber,
          expectedBaseBranch: payload.expectedBaseBranch,
          expectedHeadBranch: payload.expectedHeadBranch,
          expectedHeadSha: headSha,
        },
      };
    case 'update_base_branch': {
      const number = prNumber;
      if (typeof number !== 'number' || payload.rebaseOntoNewBase === true) {
        throw new CloudPullRequestRequestError('stale-state', null);
      }
      return {
        route: 'pr/action',
        body: {
          action: 'update_base_branch',
          idempotencyKey: newIdempotencyKey(),
          expectedPrNumber: number,
          baseBranch: payload.baseBranch,
        },
      };
    }
    default:
      throw new Error(`cloud: pr.action ${payload.action} is not supported`);
  }
}

function repositoryActionRequest(
  payload: RemoteControlPrActionPayload,
  views: Views,
  worktreeLocalId: string,
  multiRepo: boolean,
): ReturnType<typeof actionRequest> {
  const target = multiRepoTarget(
    views.actionRepos[worktreeLocalId],
    payload.repoIds,
    multiRepo,
  );
  const rootGit = views.gitStates[worktreeLocalId] ?? null;
  if (target === null) {
    return actionRequest(
      payload,
      rootGit,
      views.prStatuses[worktreeLocalId]?.number,
    );
  }
  const { repo } = target;
  const request = actionRequest(
    payload,
    target.root
      ? rootGit
      : { branch: repo?.headBranch ?? null, headSha: repo?.headSha ?? null },
    target.root
      ? (repo?.status?.number ?? views.prStatuses[worktreeLocalId]?.number)
      : repo?.status?.number,
  );
  return { ...request, body: { ...request.body, repoId: target.repoId } };
}

function toEntity(
  status: RemoteControlPrStatus,
  worktreeLocalId: string,
): RemoteControlPrStatusEntity {
  const { creationProgress, ...rest } = status;
  return {
    ...rest,
    ...(creationProgress === null || creationProgress === undefined
      ? {}
      : { creationProgress }),
    localId: worktreeLocalId,
    worktreeLocalId,
  };
}

function withView(
  views: Views,
  worktreeLocalId: string,
  view: CloudPullRequestViewResponse,
): Views {
  const others = { ...views.prStatuses };
  delete others[worktreeLocalId];
  return {
    actionRepos: {
      ...views.actionRepos,
      [worktreeLocalId]: view.actions?.repos ?? [],
    },
    prStatuses:
      view.status === null
        ? others
        : {
            ...others,
            [worktreeLocalId]: toEntity(view.status, worktreeLocalId),
          },
    gitStates: { ...views.gitStates, [worktreeLocalId]: view.git },
    actionStates: {
      ...views.actionStates,
      [worktreeLocalId]: {
        ...(views.actionStates[worktreeLocalId] ?? IDLE_ACTION_VIEW),
        repo: view.actions?.repos[0] ?? null,
        repos: view.actions?.repos ?? [],
      },
    },
  };
}

export function useCloudPullRequests(
  options: UseCloudPullRequestsOptions,
): CloudPullRequestsState {
  const requestRef = useRef(options.request ?? requestCloudPullRequest);
  const requestActionRef = useRef(
    options.requestAction ?? requestCloudPullRequestAction,
  );
  const requestCancelRef = useRef(
    options.requestCancel ?? requestCloudGitCancel,
  );
  const sleepRef = useRef(
    options.sleep ??
      ((ms: number): Promise<void> =>
        new Promise((resolve) => {
          setTimeout(resolve, ms);
        })),
  );
  const nowRef = useRef(options.now ?? ((): number => Date.now()));
  const isMultiRepoRef = useRef(options.isMultiRepoWorktree);
  const webCoreRef = useRef(options.webCore);
  const readShellRef = useRef(options.readShell);
  const enabledRef = useRef(options.enabled);
  useEffect(() => {
    requestRef.current = options.request ?? requestCloudPullRequest;
    requestActionRef.current =
      options.requestAction ?? requestCloudPullRequestAction;
    requestCancelRef.current = options.requestCancel ?? requestCloudGitCancel;
    if (options.sleep !== undefined) sleepRef.current = options.sleep;
    nowRef.current = options.now ?? ((): number => Date.now());
    isMultiRepoRef.current = options.isMultiRepoWorktree;
    webCoreRef.current = options.webCore;
    readShellRef.current = options.readShell;
    enabledRef.current = options.enabled;
  }, [
    options.enabled,
    options.isMultiRepoWorktree,
    options.readShell,
    options.webCore,
    options.now,
    options.request,
    options.requestAction,
    options.requestCancel,
    options.sleep,
  ]);
  const [views, setViews] = useState<Views>(EMPTY_VIEWS);
  const viewsRef = useRef<Views>(EMPTY_VIEWS);
  const inFlightRef = useRef(new Map<string, Promise<void>>());
  const creatingRef = useRef(
    new Map<
      string,
      {
        readonly create: Promise<void>;
        readonly refresh: Promise<void>;
      }
    >(),
  );
  const pausedUntilRef = useRef(new Map<string, number>());
  const ticketsRef = useRef(new Map<string, number>());
  const appliedRef = useRef(new Map<string, number>());
  const webCoreRowsRef = useRef(
    new Map<string, readonly CloudPullRequestWebCoreRow[]>(),
  );
  const webCoreStepsRef = useRef(new Map<string, WebCoreConnection>());
  const scopeKey = options.scopeKey ?? '';
  const scopeRef = useRef(scopeKey);

  useEffect(() => {
    if (scopeRef.current === scopeKey) return;
    scopeRef.current = scopeKey;
    viewsRef.current = EMPTY_VIEWS;
    inFlightRef.current = new Map();
    creatingRef.current = new Map();
    pausedUntilRef.current = new Map();
    ticketsRef.current = new Map();
    appliedRef.current = new Map();
    webCoreRowsRef.current = new Map();
    webCoreStepsRef.current = new Map();
    setViews(EMPTY_VIEWS);
  }, [scopeKey]);

  const ticket = useCallback((worktreeLocalId: string): number => {
    const next = (ticketsRef.current.get(worktreeLocalId) ?? 0) + 1;
    ticketsRef.current.set(worktreeLocalId, next);
    return next;
  }, []);

  const apply = useCallback(
    (
      scope: string,
      worktreeLocalId: string,
      issued: number,
      view: CloudPullRequestViewResponse,
      rows?: readonly CloudPullRequestWebCoreRow[],
    ): void => {
      if (scope !== scopeRef.current) return;
      if ((appliedRef.current.get(worktreeLocalId) ?? 0) > issued) return;
      appliedRef.current.set(worktreeLocalId, issued);
      if (rows !== undefined) webCoreRowsRef.current.set(worktreeLocalId, rows);
      viewsRef.current = withView(viewsRef.current, worktreeLocalId, view);
      setViews(viewsRef.current);
    },
    [],
  );

  const fail = useCallback(
    (
      scope: string,
      worktreeLocalId: string,
      issued: number,
      error: unknown,
    ): void => {
      if (scope !== scopeRef.current) return;
      if ((appliedRef.current.get(worktreeLocalId) ?? 0) > issued) return;
      if (
        (viewsRef.current.actionStates[worktreeLocalId]?.pendingPayload ??
          null) !== null
      ) {
        return;
      }
      appliedRef.current.set(worktreeLocalId, issued);
      const message =
        error instanceof CloudPullRequestRequestError
          ? error.message
          : new CloudPullRequestRequestError(null, null).message;
      const current = viewsRef.current.prStatuses[worktreeLocalId];
      viewsRef.current = {
        ...viewsRef.current,
        prStatuses: {
          ...viewsRef.current.prStatuses,
          [worktreeLocalId]: {
            ...(current ?? {
              localId: worktreeLocalId,
              worktreeLocalId,
            }),
            refreshError: message,
          },
        },
      };
      setViews(viewsRef.current);
    },
    [],
  );

  const remember = useCallback(
    (worktreeLocalId: string, error: unknown): void => {
      if (
        error instanceof CloudPullRequestRequestError &&
        error.code === 'github-rate-limited' &&
        error.retryAt !== null
      ) {
        pausedUntilRef.current.set(worktreeLocalId, error.retryAt.getTime());
      }
    },
    [],
  );

  const webCoreTarget = useCallback((worktreeLocalId: string) => {
    const connection = webCoreRef.current?.current ?? null;
    if (connection === null) return null;
    const shell = readShellRef.current?.() ?? null;
    return {
      connection,
      scope:
        shell === null
          ? null
          : cloudPullRequestRefreshScope(shell, worktreeLocalId),
    };
  }, []);

  const refreshNow = useCallback(
    (chatExternalId: string, worktreeLocalId: string): Promise<void> => {
      if (
        (pausedUntilRef.current.get(worktreeLocalId) ?? 0) > nowRef.current()
      ) {
        return Promise.resolve();
      }
      const pending = inFlightRef.current.get(worktreeLocalId);
      if (pending !== undefined) return pending;
      const scope = scopeRef.current;
      const inFlight = inFlightRef.current;
      const issued = ticket(worktreeLocalId);
      const core = webCoreTarget(worktreeLocalId);
      const answer =
        core === null
          ? requestRef
              .current(chatExternalId, 'refresh', {})
              .then((view) => ({ view, rows: undefined }))
          : core.scope === null
            ? Promise.reject(
                new CloudPullRequestRequestError('not-found', null),
              )
            : refreshCloudPullRequestOverWebCore(core.connection, core.scope);
      const next = answer
        .then(({ view, rows }) =>
          apply(scope, worktreeLocalId, issued, view, rows),
        )
        .catch((error: unknown) => {
          if (scope === scopeRef.current) remember(worktreeLocalId, error);
          fail(scope, worktreeLocalId, issued, error);
          throw error;
        })
        .finally(() => {
          if (inFlight.get(worktreeLocalId) === next) {
            inFlight.delete(worktreeLocalId);
          }
        });
      inFlight.set(worktreeLocalId, next);
      return next;
    },
    [apply, fail, remember, ticket, webCoreTarget],
  );

  const refresh = useCallback(
    (chatExternalId: string, worktreeLocalId: string): Promise<void> =>
      creatingRef.current.get(worktreeLocalId)?.refresh ??
      refreshNow(chatExternalId, worktreeLocalId),
    [refreshNow],
  );

  const webCoreRow = useCallback(
    async (
      chatExternalId: string,
      worktreeLocalId: string,
      repoId: unknown,
    ): Promise<CloudPullRequestWebCoreRow> => {
      const row = (): CloudPullRequestWebCoreRow | undefined => {
        const rows = webCoreRowsRef.current.get(worktreeLocalId);
        return repoId === undefined
          ? rows?.[0]
          : rows?.find((each) => each.repoId === repoId);
      };
      if (row() === undefined)
        await refreshNow(chatExternalId, worktreeLocalId);
      const known = row();
      if (known === undefined)
        throw new CloudPullRequestRequestError('not-found', null);
      return known;
    },
    [refreshNow],
  );

  const changeOverWebCore = useCallback(
    (
      chatExternalId: string,
      worktreeLocalId: string,
      body: Record<string, unknown>,
    ): Promise<CloudPullRequestViewResponse | null> | null => {
      const core = webCoreTarget(worktreeLocalId);
      if (core === null) return null;
      const scope = scopeRef.current;
      return (async () => {
        const known = await webCoreRow(
          chatExternalId,
          worktreeLocalId,
          body.repoId,
        );
        if (core.scope === null)
          throw new CloudPullRequestRequestError('not-found', null);
        const done = await changeCloudPullRequestOverWebCore(
          core.connection,
          core.scope,
          known,
          body,
        );
        if (done === null) return null;
        if (scope === scopeRef.current)
          webCoreRowsRef.current.set(worktreeLocalId, done.rows);
        return done.view;
      })();
    },
    [webCoreRow, webCoreTarget],
  );

  const create = useCallback(
    (
      chatExternalId: string,
      worktreeLocalId: string,
      input: CloudPullRequestCreateInput,
    ): Promise<void> => {
      const creating = creatingRef.current;
      const pending = creating.get(worktreeLocalId);
      if (pending !== undefined) return pending.create;
      const git = viewsRef.current.gitStates[worktreeLocalId] ?? null;
      if (git === null || git.branch === null || git.headSha === null) {
        return Promise.reject(
          new CloudPullRequestRequestError('repository-not-ready', null),
        );
      }
      const scope = scopeRef.current;
      inFlightRef.current.delete(worktreeLocalId);
      const repo = multiRepoTarget(
        viewsRef.current.actionRepos[worktreeLocalId],
        undefined,
        isMultiRepoRef.current?.(worktreeLocalId) === true,
      );
      const body = {
        expectedBaseBranch: input.expectedBaseBranch,
        expectedHeadBranch: git.branch,
        expectedHeadSha: git.headSha,
        ...(repo === null ? {} : { repoId: repo.repoId }),
      };
      const created = (
        changeOverWebCore(chatExternalId, worktreeLocalId, body) ??
        requestRef.current(chatExternalId, 'create', body)
      )
        .then((view) => {
          if (view !== null && scope === scopeRef.current) {
            apply(scope, worktreeLocalId, ticket(worktreeLocalId), view);
          }
        })
        .catch((error: unknown) => {
          if (scope === scopeRef.current) remember(worktreeLocalId, error);
          throw error;
        });
      const afterCreate = (): Promise<void> =>
        scope === scopeRef.current
          ? refreshNow(chatExternalId, worktreeLocalId)
          : Promise.resolve();
      const refreshed = created.then(afterCreate, afterCreate);
      const next = created
        .then(
          () => refreshed.catch((): undefined => undefined),
          async (error: unknown) => {
            await refreshed.catch((): undefined => undefined);
            throw error;
          },
        )
        .finally(() => {
          creating.delete(worktreeLocalId);
        });
      creating.set(worktreeLocalId, { create: next, refresh: refreshed });
      return next;
    },
    [apply, changeOverWebCore, refreshNow, remember, ticket],
  );

  const patchAction = useCallback(
    (
      scope: string,
      worktreeLocalId: string,
      patch: Partial<CloudPullRequestActionView>,
    ): void => {
      if (scope !== scopeRef.current) return;
      viewsRef.current = withActionState(
        viewsRef.current,
        worktreeLocalId,
        patch,
      );
      setViews(viewsRef.current);
    },
    [],
  );

  const cancelSentRef = useRef(new Map<string, Promise<boolean>>());
  const sendCancel = useCallback(
    (
      scope: string,
      chatExternalId: string,
      worktreeLocalId: string,
      operationId: string,
    ): Promise<boolean> => {
      const existing = cancelSentRef.current.get(operationId);
      if (existing !== undefined) return existing;
      if (
        (pausedUntilRef.current.get(worktreeLocalId) ?? 0) > nowRef.current()
      ) {
        return Promise.resolve(false);
      }
      const repo = multiRepoTarget(
        viewsRef.current.actionRepos[worktreeLocalId],
        viewsRef.current.actionStates[worktreeLocalId]?.pendingPayload?.repoIds,
        isMultiRepoRef.current?.(worktreeLocalId) === true,
      );
      const webCore = webCoreStepsRef.current.get(operationId);
      const sent = (
        webCore !== undefined
          ? cancelCloudGitOverWebCore(webCore, operationId)
          : repo === null
            ? requestCancelRef.current(chatExternalId, operationId)
            : requestCancelRef.current(chatExternalId, operationId, repo.repoId)
      )
        .then(() => {
          if (
            viewsRef.current.actionStates[worktreeLocalId]?.operationId ===
            operationId
          ) {
            patchAction(scope, worktreeLocalId, { error: null });
          }
          return true;
        })
        .catch((error: unknown) => {
          cancelSentRef.current.delete(operationId);
          if (scope !== scopeRef.current) return false;
          remember(worktreeLocalId, error);
          const current = viewsRef.current.actionStates[worktreeLocalId];
          if (current?.operationId !== operationId) return false;
          const message =
            error instanceof CloudPullRequestRequestError
              ? error.message
              : new CloudPullRequestRequestError(null, null).message;
          patchAction(scope, worktreeLocalId, {
            error: message,
            errorSeq: current.errorSeq + (current.error === message ? 0 : 1),
          });
          return false;
        });
      cancelSentRef.current.set(operationId, sent);
      return sent;
    },
    [patchAction, remember],
  );

  const cancel = useCallback(
    async (chatExternalId: string, worktreeLocalId: string): Promise<void> => {
      const view = viewsRef.current.actionStates[worktreeLocalId];
      if (
        view === undefined ||
        view.pendingPayload === null ||
        view.pendingPayload.action === 'update_base_branch' ||
        view.cancellationRequested
      ) {
        return;
      }
      patchAction(scopeRef.current, worktreeLocalId, {
        cancellationRequested: true,
      });
      if (view.operationId !== null) {
        await sendCancel(
          scopeRef.current,
          chatExternalId,
          worktreeLocalId,
          view.operationId,
        );
      }
    },
    [patchAction, sendCancel],
  );

  const follow = useCallback(
    async (
      scope: string,
      chatExternalId: string,
      worktreeLocalId: string,
      route: CloudPullRequestActionRoute,
      body: Record<string, unknown>,
    ): Promise<{
      readonly view: CloudPullRequestViewResponse | null;
    } | null> => {
      const merged =
        route === 'pr/action' && body.action === 'merge'
          ? changeOverWebCore(chatExternalId, worktreeLocalId, body)
          : null;
      const chained =
        route === 'pr/action' &&
        (body.action === 'commit' || body.action === 'create_auto');
      const aligning =
        route === 'pr/action' && body.action === 'update_base_branch';
      const target =
        route === 'pr/action' && !chained && !aligning
          ? null
          : webCoreTarget(worktreeLocalId);
      const core =
        target !== null &&
        (!chained ||
          (target.connection.schemaRevision?.('worker.git.commit') ?? 1) >=
            WORKER_GIT_COMMIT_SCHEMA_REVISION)
          ? target
          : null;
      const send = async (
        sent: Record<string, unknown>,
      ): Promise<CloudPullRequestActionResponse> => {
        if (core === null)
          return requestActionRef.current(chatExternalId, route, sent);
        if (core.scope === null)
          throw new CloudPullRequestRequestError('not-found', null);
        const answer = aligning
          ? await alignBaseOverWebCore(
              core.connection,
              core.scope,
              await webCoreRow(chatExternalId, worktreeLocalId, sent.repoId),
              sent,
            )
          : route === 'pr/action'
            ? await chainCloudPullRequestOverWebCore(
                core.connection,
                core.scope,
                sent,
              )
            : await gitActionOverWebCore(
                core.connection,
                core.scope,
                route,
                sent,
              );
        if (typeof answer.operationId === 'string')
          webCoreStepsRef.current.set(answer.operationId, core.connection);
        return answer;
      };
      let outcome: CloudPullRequestActionResponse =
        merged === null
          ? await send(body)
          : { pending: false, view: await merged };
      let resends = 0;
      let followedOperationId: string | null = null;
      let followedStep: string | null = null;
      while (outcome.pending && scope === scopeRef.current) {
        const operationId = outcome.operationId ?? null;
        const step = outcome.step ?? null;
        if (operationId !== followedOperationId || step !== followedStep) {
          resends = 0;
          followedOperationId = operationId;
          followedStep = step;
        }
        if (
          resends >= (core === null ? PENDING_MAX_RESENDS : WEB_CORE_MAX_READS)
        )
          break;
        resends += 1;
        const headSha = outcome.headSha ?? null;
        patchAction(scope, worktreeLocalId, {
          operationId,
          pendingStep: step,
        });
        const cancelling = (): boolean =>
          viewsRef.current.actionStates[worktreeLocalId]
            ?.cancellationRequested === true;
        if (operationId !== null) await sleepRef.current(PENDING_RETRY_MS);
        if (scope !== scopeRef.current) return null;
        if (
          cancelling() &&
          (operationId === null ||
            (await sendCancel(
              scope,
              chatExternalId,
              worktreeLocalId,
              operationId,
            )))
        ) {
          throw new CloudPullRequestRequestError('cancelled', null);
        }
        if (scope !== scopeRef.current) return null;
        const chain = route === 'pr/action';
        outcome = await send({
          ...body,
          ...(operationId === null ? {} : { operationId }),
          ...(step === null || !chain ? {} : { operationStep: step }),
          ...(headSha === null || !chain ? {} : { expectedHeadSha: headSha }),
        });
      }
      if (scope !== scopeRef.current) return null;
      if (outcome.pending) throw new ActionStillRunningError();
      return { view: outcome.view };
    },
    [changeOverWebCore, patchAction, sendCancel, webCoreRow, webCoreTarget],
  );

  const action = useCallback(
    async (
      chatExternalId: string,
      worktreeLocalId: string,
      payload: RemoteControlPrActionPayload,
    ): Promise<void> => {
      if (payload.action === 'cancel') {
        await cancel(chatExternalId, worktreeLocalId);
        return;
      }
      const scope = scopeRef.current;
      const multiRepo = isMultiRepoRef.current?.(worktreeLocalId) === true;
      const seen = viewsRef.current;
      const rows = seen.actionRepos[worktreeLocalId];
      const settled = {
        pendingPayload: null,
        plannedSteps: [],
        pendingStep: null,
        operationId: null,
        cancellationRequested: false,
      } as const;
      const begin = (
        pending: RemoteControlPrActionPayload,
        repo: ActionRepo | null,
      ): void =>
        patchAction(scope, worktreeLocalId, {
          ...settled,
          pendingPayload: pending,
          plannedSteps: remoteControlPlannedSteps(pending, repo),
          error: null,
        });
      const settle = (error: string | null): void => {
        const errorSeq =
          viewsRef.current.actionStates[worktreeLocalId]?.errorSeq ?? 0;
        patchAction(scope, worktreeLocalId, {
          ...settled,
          ...(error === null ? {} : { error, errorSeq: errorSeq + 1 }),
        });
      };
      const reread = (): Promise<void> =>
        refresh(chatExternalId, worktreeLocalId).catch(
          (): undefined => undefined,
        );
      const show = (view: CloudPullRequestViewResponse | null): void => {
        if (view !== null) {
          apply(scope, worktreeLocalId, ticket(worktreeLocalId), view);
        }
      };

      const repoIds =
        payload.repoIds !== undefined &&
        multiRepoTarget(rows, undefined, multiRepo) !== null
          ? payload.repoIds
          : null;
      if (repoIds === null) {
        const { route, body } = repositoryActionRequest(
          payload,
          seen,
          worktreeLocalId,
          multiRepo,
        );
        begin(payload, seen.actionStates[worktreeLocalId]?.repo ?? null);
        try {
          const done = await follow(
            scope,
            chatExternalId,
            worktreeLocalId,
            route,
            body,
          );
          if (done === null) return;
          show(done.view);
          patchAction(scope, worktreeLocalId, settled);
          if (done.view === null) await reread();
        } catch (error) {
          if (scope !== scopeRef.current) return;
          remember(worktreeLocalId, error);
          const cancelled = isCancelled(error);
          settle(cancelled ? null : actionFailureCopy(error));
          void reread();
          if (!cancelled) throw error;
        }
        return;
      }

      const result: RemoteControlPrMutationResult = {
        repos: [],
        failedRepos: [],
      };
      const failures: unknown[] = [];
      let fresh = false;
      let cancelled = false;
      for (const repoId of repoIds) {
        if (
          result.repos.length + result.failedRepos.length > 0 &&
          viewsRef.current.actionStates[worktreeLocalId]
            ?.cancellationRequested === true
        ) {
          cancelled = true;
          break;
        }
        const row = rows?.find((entry) => entry.repoId === repoId);
        const repoName = row?.repoName ?? repoId;
        try {
          const own = repositoryPayload(payload, repoId, row);
          const { route, body } = repositoryActionRequest(
            own,
            seen,
            worktreeLocalId,
            multiRepo,
          );
          begin(own, row ?? null);
          const done = await follow(
            scope,
            chatExternalId,
            worktreeLocalId,
            route,
            body,
          );
          if (done === null) return;
          show(done.view);
          fresh = done.view !== null;
          result.repos.push({ repoId, repoName });
        } catch (error) {
          if (scope !== scopeRef.current) return;
          remember(worktreeLocalId, error);
          if (isCancelled(error)) {
            cancelled = true;
            break;
          }
          fresh = false;
          failures.push(error);
          result.failedRepos.push({
            repoId,
            repoName,
            status: 'failed',
            error: actionFailureCopy(error),
          });
        }
      }
      if (scope !== scopeRef.current) return;
      const failed = !cancelled && failures.length > 0;
      settle(failed ? runFailureCopy(result, repoIds.length) : null);
      if (failed) {
        void reread();
        throw failures[0];
      }
      if (!fresh || cancelled) await reread();
    },
    [apply, cancel, follow, patchAction, refresh, remember, ticket],
  );

  const onTurnEnded = useCallback(
    (chatExternalId: string, worktreeLocalId: string): void => {
      if (!enabledRef.current) return;
      if (!(worktreeLocalId in viewsRef.current.gitStates)) return;
      void refresh(chatExternalId, worktreeLocalId).catch(
        (): undefined => undefined,
      );
    },
    [refresh],
  );

  const webCoreGit = useCallback(
    (
      chatExternalId: string,
      worktreeLocalId: string,
    ): CloudGitWebCoreTarget | null => {
      const core = enabledRef.current ? webCoreTarget(worktreeLocalId) : null;
      if (
        core === null ||
        core.scope === null ||
        (core.connection.schemaRevision?.('worker.git.diff.get') ?? 1) <
          WORKER_GIT_DIFF_SCHEMA_REVISION
      )
        return null;
      return {
        connection: core.connection,
        scope: core.scope,
        repositories: async () => {
          if (!webCoreRowsRef.current.has(worktreeLocalId))
            await refreshNow(chatExternalId, worktreeLocalId);
          const rows = webCoreRowsRef.current.get(worktreeLocalId);
          if (rows === undefined)
            throw new CloudPullRequestRequestError(null, null);
          return rows;
        },
      };
    },
    [refreshNow, webCoreTarget],
  );

  const port = useMemo<CloudPullRequestPort | undefined>(
    () => (options.enabled ? { refresh, create, action } : undefined),
    [action, create, options.enabled, refresh],
  );

  return {
    port,
    prStatuses: options.enabled ? views.prStatuses : EMPTY_VIEWS.prStatuses,
    gitStates: options.enabled ? views.gitStates : EMPTY_VIEWS.gitStates,
    actionStates: options.enabled
      ? views.actionStates
      : EMPTY_VIEWS.actionStates,
    onTurnEnded,
    webCoreGit,
  };
}
