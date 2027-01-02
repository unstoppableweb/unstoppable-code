import { useCallback, useEffect, useRef, useState } from 'react';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  DEFAULT_COWORK_WORKSPACE_ID,
  defaultCoworkWorkspaceIdForContext,
} from '@canopy/protocol/ui-labels';
import { isRegisteredCoworkWorkspaceId } from '@/lib/cowork-registry';
import { useProjectsStore } from '@/stores/projectsStore';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';
import { getSidebarScopingContext } from '@/components/sidebar/useSidebarScopingContext';
import { getHomeScope, isHomeCloudTarget } from './homeScope';

export const HOME_DEFAULT_CHATS_RETRY_DELAYS_MS: readonly number[] = [
  1_000, 3_000,
];
export const HOME_DEFAULT_CHATS_PENDING_DEADLINE_MS = 10_000;
export const FIRST_RUN_DEFAULT_CHATS_WAIT_MS = 3_000;

export type PersonalDefaultChatsOutcome =
  | { readonly status: 'ready' }
  | { readonly status: 'unsupported' }
  | { readonly status: 'failed'; readonly reason: 'error' | 'missing' };

export type PersonalDefaultChatsWaitOutcome =
  | PersonalDefaultChatsOutcome
  | { readonly status: 'timeout' };

export function isPersonalDefaultChatsRegistered(
  projects = useProjectsStore.getState().projects,
): boolean {
  return (
    isRegisteredCoworkWorkspaceId(DEFAULT_COWORK_WORKSPACE_ID) &&
    projects.some(
      (project) =>
        project.id === DEFAULT_COWORK_WORKSPACE_ID && project.type === 'cowork',
    )
  );
}

function isScopedWindow(): boolean {
  return useStandaloneChatStore.getState().scopedWorkspaceId !== null;
}

const inFlight = new Map<string, Promise<PersonalDefaultChatsOutcome>>();

export function homeSendTargetSessionKey(): string {
  return JSON.stringify([
    useWorkspaceContextStore.getState().accountEpoch,
    useStandaloneChatStore.getState().scopedWorkspaceId,
    getSidebarScopingContext(),
  ]);
}

async function provisionPersonalDefaultChats(
  session: string,
): Promise<PersonalDefaultChatsOutcome> {
  try {
    await useStandaloneChatStore.getState().loadChatProjects();
    if (homeSendTargetSessionKey() !== session)
      return { status: 'unsupported' };
    await useProjectsStore
      .getState()
      .loadProjects({ silent: true, requireSuccess: true });
  } catch (error) {
    reportClientAppError(error);
    return { status: 'failed', reason: 'error' };
  }
  if (homeSendTargetSessionKey() !== session) return { status: 'unsupported' };
  if (isPersonalDefaultChatsRegistered()) return { status: 'ready' };
  reportClientAppError(
    new Error(
      'Chats workspace was not listed after chat projects loaded (CAN-7038)',
    ),
  );
  return { status: 'failed', reason: 'missing' };
}

export function ensurePersonalDefaultChats(): Promise<PersonalDefaultChatsOutcome> {
  const scopedWorkspaceId = useStandaloneChatStore.getState().scopedWorkspaceId;
  if (
    scopedWorkspaceId !== null &&
    scopedWorkspaceId !== DEFAULT_COWORK_WORKSPACE_ID
  )
    return Promise.resolve({ status: 'unsupported' });
  if (isPersonalDefaultChatsRegistered()) {
    return Promise.resolve({ status: 'ready' });
  }
  if (isScopedWindow()) return Promise.resolve({ status: 'unsupported' });
  const session = homeSendTargetSessionKey();
  const outstanding = inFlight.get(session);
  if (outstanding) return outstanding;
  const attempt = provisionPersonalDefaultChats(session).finally(() => {
    if (inFlight.get(session) === attempt) inFlight.delete(session);
  });
  inFlight.set(session, attempt);
  return attempt;
}

export function waitForPersonalDefaultChats(
  timeoutMs: number,
): Promise<PersonalDefaultChatsWaitOutcome> {
  return waitForChatsAttempt(ensurePersonalDefaultChats(), timeoutMs);
}

function waitForChatsAttempt(
  attempt: Promise<PersonalDefaultChatsOutcome>,
  timeoutMs: number,
): Promise<PersonalDefaultChatsWaitOutcome> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      resolve({ status: 'timeout' });
    }, timeoutMs);
    void attempt.then((outcome) => {
      clearTimeout(timer);
      resolve(outcome);
    });
  });
}

export function waitForHomeDefaultChats(
  workspaceId: string,
): Promise<PersonalDefaultChatsWaitOutcome> {
  if (workspaceId === DEFAULT_COWORK_WORKSPACE_ID) {
    return waitForPersonalDefaultChats(FIRST_RUN_DEFAULT_CHATS_WAIT_MS);
  }
  const context = getSidebarScopingContext();
  if (
    isScopedWindow() ||
    context?.kind !== 'organization' ||
    defaultCoworkWorkspaceIdForContext(context) !== workspaceId
  ) {
    return Promise.resolve({ status: 'unsupported' });
  }
  const session = homeSendTargetSessionKey();
  const key = JSON.stringify([session, workspaceId]);
  let attempt = inFlight.get(key);
  if (!attempt) {
    const organizationId = context.organizationId;
    attempt = (async (): Promise<PersonalDefaultChatsOutcome> => {
      try {
        await window.api.chatProject.ensureOrgDefaultCoworkWorkspace(
          organizationId,
        );
        if (homeSendTargetSessionKey() !== session)
          return { status: 'unsupported' };
        await useProjectsStore
          .getState()
          .loadProjects({ silent: true, requireSuccess: true });
        if (homeSendTargetSessionKey() !== session)
          return { status: 'unsupported' };
        if (
          isRegisteredCoworkWorkspaceId(workspaceId) &&
          useProjectsStore
            .getState()
            .projects.some(
              (project) =>
                project.id === workspaceId && project.type === 'cowork',
            )
        ) {
          return { status: 'ready' };
        }
        reportClientAppError(
          new Error(
            'Organization Chats was not registered after provisioning (CAN-7038)',
          ),
        );
        return { status: 'failed', reason: 'missing' };
      } catch (error) {
        reportClientAppError(error);
        return { status: 'failed', reason: 'error' };
      }
    })().finally(() => inFlight.delete(key));
    inFlight.set(key, attempt);
  }
  return waitForChatsAttempt(attempt, FIRST_RUN_DEFAULT_CHATS_WAIT_MS);
}

export type HomeDefaultChatsState =
  | 'not-applicable'
  | 'pending'
  | 'ready'
  | 'unavailable';

export interface HomeDefaultChatsTarget {
  readonly state: HomeDefaultChatsState;
  readonly retry: () => void;
}

interface HomeRecoveryRun {
  readonly result: Promise<PersonalDefaultChatsOutcome>;
  consumers: number;
  readonly cancel: () => void;
}

const recoveryRuns = new Map<string, HomeRecoveryRun>();

function acquireHomeRecovery(): HomeRecoveryRun {
  const session = homeSendTargetSessionKey();
  const existing = recoveryRuns.get(session);
  if (existing) {
    existing.consumers += 1;
    return existing;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancelled = false;
  let settle: (outcome: PersonalDefaultChatsOutcome) => void = () => {};
  const deadline = Date.now() + HOME_DEFAULT_CHATS_PENDING_DEADLINE_MS;
  const result = new Promise<PersonalDefaultChatsOutcome>((resolve) => {
    settle = resolve;
  });
  const finish = (outcome: PersonalDefaultChatsOutcome): void => {
    if (recoveryRuns.get(session) === run) recoveryRuns.delete(session);
    settle(outcome);
  };
  const run: HomeRecoveryRun = {
    result,
    consumers: 1,
    cancel: (): void => {
      cancelled = true;
      clearTimeout(timer);
      finish({ status: 'unsupported' });
    },
  };
  recoveryRuns.set(session, run);
  let retriesUsed = 0;
  const attempt = (): void => {
    if (cancelled) return;
    if (Date.now() >= deadline) {
      finish({ status: 'failed', reason: 'missing' });
      return;
    }
    void ensurePersonalDefaultChats().then((outcome) => {
      if (cancelled) return;
      const delay = HOME_DEFAULT_CHATS_RETRY_DELAYS_MS[retriesUsed];
      if (
        outcome.status === 'failed' &&
        delay !== undefined &&
        Date.now() < deadline
      ) {
        retriesUsed += 1;
        timer = setTimeout(attempt, delay);
      } else {
        finish(outcome);
      }
    });
  };
  attempt();
  return run;
}

export function useHomeDefaultChatsTarget(
  needed: boolean,
): HomeDefaultChatsTarget {
  const registered = useProjectsStore((state) =>
    isPersonalDefaultChatsRegistered(state.projects),
  );
  const hydrated = useProjectsStore((state) => state.hasHydratedProjects);
  const scoped = useStandaloneChatStore(
    (state) => state.scopedWorkspaceId !== null,
  );
  const accountEpoch = useWorkspaceContextStore((state) => state.accountEpoch);
  const context = useWorkspaceContextStore((state) => state.state.context);
  const applicable = needed && !scoped;
  const [attemptRun, setAttemptRun] = useState(0);
  const [failedRun, setFailedRun] = useState<number | null>(null);
  const runRef = useRef(0);

  useEffect(() => {
    if (!applicable || registered) return undefined;
    const run = ++runRef.current;
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const schedule = (callback: () => void, delayMs: number): void => {
      const timer = setTimeout(() => {
        timers.delete(timer);
        callback();
      }, delayMs);
      timers.add(timer);
    };
    let recovery: HomeRecoveryRun | undefined;
    let expired = false;
    setFailedRun(null);
    const attempt = (): void => {
      recovery = acquireHomeRecovery();
      void recovery.result.then((outcome) => {
        if (runRef.current !== run || expired || outcome.status === 'ready')
          return;
        setFailedRun(attemptRun);
      });
    };
    if (hydrated || attemptRun > 0) attempt();
    schedule(() => {
      expired = true;
      if (runRef.current === run) setFailedRun(attemptRun);
    }, HOME_DEFAULT_CHATS_PENDING_DEADLINE_MS);
    return (): void => {
      if (runRef.current === run) runRef.current += 1;
      timers.forEach((timer) => clearTimeout(timer));
      if (recovery) {
        recovery.consumers -= 1;
        if (recovery.consumers === 0) recovery.cancel();
      }
    };
  }, [applicable, registered, hydrated, attemptRun, accountEpoch, context]);

  const retry = useCallback((): void => {
    setAttemptRun((current) => current + 1);
  }, []);

  if (!applicable) return { state: 'not-applicable', retry };
  if (registered) return { state: 'ready', retry };
  return {
    state: failedRun === attemptRun ? 'unavailable' : 'pending',
    retry,
  };
}

export type HomeTargetReadiness = 'ready' | 'pending' | 'unavailable';

export function resolveHomeTargetReadiness(input: {
  readonly workspaceId: string | null;
  readonly fallbackWorkspaceId: string | null;
  readonly personalDefaultRegistered: boolean;
  readonly defaultChats: HomeDefaultChatsState;
  readonly targetUsable: boolean;
  readonly hydrated?: boolean;
  readonly contextReady?: boolean;
}): HomeTargetReadiness {
  if (input.hydrated === false || input.contextReady === false)
    return 'pending';
  const awaitsDefault = (id: string): boolean =>
    id === DEFAULT_COWORK_WORKSPACE_ID && !input.personalDefaultRegistered;
  const defaultChatsReadiness = (): HomeTargetReadiness =>
    input.defaultChats === 'unavailable' ||
    input.defaultChats === 'not-applicable'
      ? 'unavailable'
      : 'pending';
  if (input.workspaceId !== null) {
    if (awaitsDefault(input.workspaceId)) return defaultChatsReadiness();
    return input.targetUsable ? 'ready' : 'unavailable';
  }
  if (
    input.fallbackWorkspaceId !== null &&
    !awaitsDefault(input.fallbackWorkspaceId)
  ) {
    return 'pending';
  }
  return defaultChatsReadiness();
}

export function homeSeedKey(input: {
  readonly contextKey: string;
  readonly fallbackWorkspaceId: string | null;
  readonly fallbackUsable: boolean;
  readonly projectCount: number;
  readonly projectIds: readonly string[];
  readonly hydrated: boolean;
}): string {
  return JSON.stringify([
    input.contextKey,
    input.fallbackWorkspaceId,
    input.fallbackUsable,
    input.projectCount,
    input.projectIds,
    input.hydrated,
  ]);
}

export function useHomePendingDeadline(
  pending: boolean,
  session: string,
): {
  readonly expired: boolean;
  readonly retry: () => void;
  readonly generation: number;
} {
  const [generation, setGeneration] = useState(0);
  const [expiredKey, setExpiredKey] = useState<string | null>(null);
  const key = JSON.stringify([session, generation]);
  useEffect(() => {
    if (!pending) {
      setExpiredKey(null);
      return undefined;
    }
    const timer = setTimeout(
      () => setExpiredKey(key),
      HOME_DEFAULT_CHATS_PENDING_DEADLINE_MS,
    );
    return (): void => clearTimeout(timer);
  }, [pending, key]);
  const retry = useCallback(
    (): void => setGeneration((value) => value + 1),
    [],
  );
  return { expired: expiredKey === key, retry, generation };
}

export function isHomeSendTargetUsable(
  workspaceId: string | null,
  failedWorkspaceIds = useProjectsStore.getState().failedWorkspaceIds,
): boolean {
  if (workspaceId === null) return false;
  const scoped = useStandaloneChatStore.getState().scopedWorkspaceId;
  if (scoped !== null && scoped !== workspaceId) return false;
  const scope = getHomeScope();
  if (!scope.isInScope(workspaceId)) return false;
  if (isHomeCloudTarget(workspaceId)) {
    return true;
  }
  const state = useProjectsStore.getState();
  const project = state.projects.find((item) => item.id === workspaceId);
  return (
    project !== undefined &&
    !failedWorkspaceIds.has(workspaceId) &&
    (project.type !== 'cowork' || isRegisteredCoworkWorkspaceId(workspaceId))
  );
}
