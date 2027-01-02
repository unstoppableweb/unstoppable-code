import { saveChatPluginSelections } from '@/lib/chatPluginSelectionSave';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  ACCOUNT_MCP_TRY_IT_SOURCE_ID,
  CURATED_MCP_TRY_IT_SOURCE_ID,
  type TryItCapability,
} from '@canopy/protocol/try-it';
import {
  resolveTryItSignInGate,
  resumeTryItContinuationAfterSetup,
  sameTryItCapability,
  tryItCapabilityReadiness,
  type TryItSignInGateState,
} from '@canopy/protocol/try-it/continuation';
import type {
  CanopyCloudAccountPublicState,
  ChatTabPluginSelections,
} from '@canopy/desktop-shared/types';
import { isConclusiveAccountRead } from '@canopy/desktop-shared/lib/canopy-cloud-account-read';
import { isSavedReferenceOfWorktreeRow } from '@canopy/desktop-shared/lib/worktree-saved-references';
import {
  tryItAccountKey,
  useTryItAccount,
} from '@/hooks/useCanopyCloudConnected';
import {
  readTryItChatLaunch,
  rebindTryItChatLaunch,
  subscribeTryItChatLaunch,
  type DesktopTryItLaunch,
} from '@/lib/tryItChat';
import {
  parseTryItContinuation,
  readTryItContinuation,
  readTryItContinuationRaw,
  subscribeTryItContinuation,
  updateTryItContinuation,
  withoutTryItFailure,
  writeTryItContinuation,
  type DesktopTryItContinuation,
} from '@/lib/tryItContinuation';
import {
  isConnectedNonGuest,
  useCloudConnectGateStore,
  type CloudConnectGateContext,
} from '@/stores/cloudConnectGateStore';
import { useChatStore } from '@/stores/chatStore';
import { useProjectsStore } from '@/stores/projectsStore';
import {
  queueDesktopTryItSelectionUpdate,
  runDesktopTryItContinuation,
} from '@/lib/tryItContinuationRunner';

export interface DesktopTryItTarget {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

export interface UseTryItSignInContinuationInput {
  target: DesktopTryItTarget;
  unresolvedCapabilities: readonly TryItCapability[];
  hasUserTurn: boolean;
  initialSendPending: boolean;
  setup?: 'idle' | 'active' | 'cancelled' | 'failed';
}

export interface DesktopTryItSignIn {
  state: TryItSignInGateState;
  capability: TryItCapability | null;
  promptSaved: boolean;
  retry: 'authentication' | 'continuation' | 'setup';
  signIn: () => void;
  retryContinuation: () => void;
  setupRequestId: string | null;
  accountKey: string | null;
  resumeAfterSetup: (requestId: string) => boolean;
}

export function isAccountGatedCapability(capability: TryItCapability): boolean {
  return (
    capability.kind === 'mcp' &&
    (capability.sourceId === CURATED_MCP_TRY_IT_SOURCE_ID ||
      capability.sourceId === ACCOUNT_MCP_TRY_IT_SOURCE_ID)
  );
}

function namesTargetWorktree(
  target: DesktopTryItTarget,
  savedWorktreeId: string,
): boolean {
  if (savedWorktreeId === target.worktreeId) return true;
  const project = useProjectsStore
    .getState()
    .projects.find((candidate) => candidate.id === target.projectId);
  const row =
    project && project.type !== 'cowork'
      ? project.worktrees.find((entry) => entry.uuid === target.worktreeId)
      : undefined;
  return (
    row !== undefined && isSavedReferenceOfWorktreeRow(row, savedWorktreeId)
  );
}

function findAccountTryItLaunch(
  target: DesktopTryItTarget,
  capabilities: readonly TryItCapability[],
  accountKey: string,
  read: typeof readTryItChatLaunch = readTryItChatLaunch,
): DesktopTryItLaunch | null {
  for (const capability of capabilities) {
    if (!isAccountGatedCapability(capability)) continue;
    const launch = read(accountKey, capability);
    if (
      launch?.chatId === target.chatId &&
      launch.location?.projectId === target.projectId &&
      namesTargetWorktree(target, launch.location.worktreeId)
    )
      return launch;
  }
  return null;
}

async function authenticatedAccountKey(): Promise<string | null> {
  try {
    const account = await window.api.loadCanopyCloudAccount();
    if (!isConclusiveAccountRead(account) || !isConnectedNonGuest(account))
      return null;
    const key = tryItAccountKey(account);
    return key === 'guest' ? null : key;
  } catch {
    return null;
  }
}

export async function bindTryItContinuation(
  target: DesktopTryItTarget,
  requestId: string,
  destinationAccountKey: string,
): Promise<void> {
  const record = readTryItContinuation(target.chatId);
  if (
    record?.requestId !== requestId ||
    record.host?.projectId !== target.projectId ||
    !namesTargetWorktree(target, record.host.worktreeId)
  )
    return;
  const selections = (): ChatTabPluginSelections | null => {
    const tab = useChatStore
      .getState()
      .worktreeChats[`${target.projectId}/${target.worktreeId}`]?.tabs.find(
        (candidate) => candidate.id === target.chatId,
      );
    return tab && !tab.readOnly && !tab.pendingInitialCreation
      ? (tab.pluginSelections ?? {
          collectionIds: [],
          skillRefs: [],
          pluginRefs: [],
        })
      : null;
  };
  await runDesktopTryItContinuation(target.chatId, destinationAccountKey, {
    accountKey: authenticatedAccountKey,
    selections,
    connections: () => window.mcpServers.listAccountConnections(),
    updateSelections: (resolve, canContinue) =>
      queueDesktopTryItSelectionUpdate(target, async () => {
        while (await canContinue()) {
          const before = selections();
          if (!before) return;
          const pluginSelections = resolve(before);
          await saveChatPluginSelections({ ...target, pluginSelections });
          if (!(await canContinue())) return;
          const latest = selections();
          if (!latest) return;
          const accepted = resolve(latest);
          if (JSON.stringify(accepted) !== JSON.stringify(pluginSelections))
            continue;
          useChatStore
            .getState()
            .setPluginSelections(accepted, target, undefined, {
              runtimeAlreadyUpdated: true,
            });
          return;
        }
      }),
    rebind: (record, accountKey) => {
      rebindTryItChatLaunch({
        fromAccountId: record.sourceAccountKey,
        toAccountId: accountKey,
        capability: record.capability,
        chatId: target.chatId,
      });
    },
  });
}

function freshContinuation(
  launch: DesktopTryItLaunch,
  target: DesktopTryItTarget,
): DesktopTryItContinuation {
  const tab = useChatStore
    .getState()
    .worktreeChats[`${target.projectId}/${target.worktreeId}`]?.tabs.find(
      (candidate) => candidate.id === target.chatId,
    );
  return {
    version: 1,
    ...(launch.version === 2 ? { intent: 'select-capability' as const } : {}),
    sourceChatId: target.chatId,
    sourceSessionId: target.chatId,
    sourceAccountKey: launch.accountId,
    capability: launch.capability,
    sourceRequestId: launch.requestId,
    requestId: crypto.randomUUID(),
    prompt: launch.prompt,
    createdAtMs: Date.now(),
    status: 'pending',
    host: {
      projectId: target.projectId,
      worktreeId: target.worktreeId,
      ...(tab?.model
        ? { model: { model: tab.model, thinkingLevel: tab.thinkingLevel } }
        : {}),
    },
  };
}

const SIGN_IN_CONTEXT: CloudConnectGateContext = { subtitle: null };

export function useTryItSignInContinuation(
  input: UseTryItSignInContinuationInput,
): DesktopTryItSignIn {
  const {
    target,
    unresolvedCapabilities,
    hasUserTurn,
    initialSendPending,
    setup = 'idle',
  } = input;
  const { projectId, worktreeId, chatId } = target;
  const account = useTryItAccount();
  const subscribe = useCallback(
    (listener: () => void) => subscribeTryItContinuation(chatId, listener),
    [chatId],
  );
  const readRaw = useCallback(() => readTryItContinuationRaw(chatId), [chatId]);
  const raw = useSyncExternalStore(subscribe, readRaw, readRaw);
  const savedRecord = useMemo(
    () => parseTryItContinuation(raw, chatId),
    [raw, chatId],
  );
  const readLaunchSnapshot = useMemo(() => {
    let snapshot: DesktopTryItLaunch | null = null;
    let serialized = 'null';
    return (): DesktopTryItLaunch | null => {
      const next =
        account.status !== 'loading' && account.accountId
          ? findAccountTryItLaunch(
              { projectId, worktreeId, chatId },
              unresolvedCapabilities,
              account.accountId,
            )
          : null;
      const nextSerialized = JSON.stringify(next);
      if (nextSerialized !== serialized) {
        serialized = nextSerialized;
        snapshot = next;
      }
      return snapshot;
    };
  }, [
    account.status,
    account.accountId,
    projectId,
    worktreeId,
    chatId,
    unresolvedCapabilities,
  ]);
  const launch = useSyncExternalStore(
    subscribeTryItChatLaunch,
    readLaunchSnapshot,
    readLaunchSnapshot,
  );
  const record =
    savedRecord?.status === 'completed' &&
    launch?.version === 2 &&
    launch.status === 'staged' &&
    !sameTryItCapability(savedRecord.capability, launch.capability)
      ? null
      : savedRecord;
  const [authentication, setAuthentication] = useState<'idle' | 'active'>(
    'idle',
  );
  const attemptRef = useRef<object | null>(null);
  const finishReadRef = useRef(0);
  const cleanupRef = useRef<(() => void) | null>(null);
  useEffect(
    () => (): void => {
      attemptRef.current = null;
      cleanupRef.current?.();
    },
    [chatId],
  );

  const capability = record?.capability ?? launch?.capability ?? null;
  const staged =
    (launch?.version === 2 && launch.status === 'staged') ||
    record?.intent === 'select-capability';
  const launchSettled =
    launch?.version === 2 ? staged : launch?.status === 'completed';
  const attemptStarted = staged || hasUserTurn;
  const readiness = capability
    ? tryItCapabilityReadiness(capability, {
        authoritative: true,
        unresolved: unresolvedCapabilities,
      })
    : 'unknown';
  const state = resolveTryItSignInGate({
    account: account.status,
    ...(account.accountId === null ? {} : { accountKey: account.accountId }),
    chatId,
    capability:
      capability && isAccountGatedCapability(capability) ? capability : null,
    transcriptLoading: false,
    initialAttemptSettled:
      !initialSendPending && (record !== null || launchSettled),
    hasUserTurn,
    staged,
    readiness,
    authentication:
      authentication === 'active'
        ? 'active'
        : record?.failure === 'authentication-cancelled'
          ? 'cancelled'
          : record?.failure === 'authentication-failed'
            ? 'failed'
            : 'idle',
    setup,
    continuation: record,
  });

  const unsaved = state === 'sign-in' && record === null ? launch : null;
  useEffect(() => {
    if (unsaved && readTryItContinuationRaw(chatId) === raw)
      writeTryItContinuation(
        freshContinuation(unsaved, { projectId, worktreeId, chatId }),
      );
  }, [unsaved, raw, projectId, worktreeId, chatId]);

  useEffect(() => {
    if (
      record !== null ||
      account.status !== 'signed-in' ||
      !account.accountId ||
      !launch ||
      !launchSettled ||
      initialSendPending ||
      !attemptStarted ||
      (readiness !== 'unresolved' && readiness !== 'needs-account') ||
      readTryItContinuationRaw(chatId) !== raw
    )
      return;
    writeTryItContinuation({
      ...freshContinuation(launch, { projectId, worktreeId, chatId }),
      destinationAccountKey: account.accountId,
      status: 'setup-required',
    });
  }, [
    record,
    raw,
    account.status,
    account.accountId,
    launch,
    launchSettled,
    initialSendPending,
    attemptStarted,
    readiness,
    projectId,
    worktreeId,
    chatId,
  ]);

  const finish = useCallback(
    async (attempt: object, requestId: string | null): Promise<void> => {
      const read = ++finishReadRef.current;
      let next: CanopyCloudAccountPublicState | null = null;
      try {
        next = await window.api.loadCanopyCloudAccount();
      } catch {
        next = null;
      }
      if (attemptRef.current !== attempt || finishReadRef.current !== read)
        return;
      attemptRef.current = null;
      setAuthentication('idle');
      if (requestId === null) return;
      const where = { projectId, worktreeId, chatId };
      const destination =
        next && isConclusiveAccountRead(next) && isConnectedNonGuest(next)
          ? tryItAccountKey(next)
          : 'guest';
      if (destination !== 'guest') {
        await bindTryItContinuation(where, requestId, destination);
        return;
      }
      updateTryItContinuation(chatId, requestId, (current) =>
        current.status === 'pending'
          ? {
              ...current,
              status: 'failed',
              failure:
                next && isConclusiveAccountRead(next)
                  ? 'authentication-cancelled'
                  : 'authentication-failed',
            }
          : current,
      );
    },
    [projectId, worktreeId, chatId],
  );

  const signIn = useCallback((): void => {
    if (account.status !== 'guest' || !capability || attemptRef.current) return;
    const existing = readTryItContinuation(chatId);
    const base: DesktopTryItContinuation | null =
      existing &&
      existing.status !== 'completed' &&
      sameTryItCapability(existing.capability, capability)
        ? existing
        : launch
          ? freshContinuation(launch, { projectId, worktreeId, chatId })
          : null;
    const pending: DesktopTryItContinuation | null = base
      ? base.destinationAccountKey !== undefined
        ? base
        : {
            ...withoutTryItFailure(base),
            status: 'pending',
            host: {
              ...base.host,
              projectId,
              worktreeId,
              authIntentAtMs: Date.now(),
            },
          }
      : null;
    const requestId =
      pending && writeTryItContinuation(pending) ? pending.requestId : null;
    const attempt = {};
    attemptRef.current = attempt;
    cleanupRef.current?.();
    setAuthentication('active');
    let opened = false;
    let disposed = false;
    const settle = (): void => {
      if (disposed) return;
      unsubscribe();
      void finish(attempt, requestId);
    };
    const proceed = (): void => {
      if (disposed) return;
      attemptRef.current = attempt;
      settle();
    };
    const unsubscribe = useCloudConnectGateStore.subscribe((gate) => {
      if (gate.pending?.proceed === proceed) opened = true;
      else if (opened) settle();
    });
    cleanupRef.current = (): void => {
      disposed = true;
      unsubscribe();
    };
    useCloudConnectGateStore
      .getState()
      .requestConnect(SIGN_IN_CONTEXT, proceed);
  }, [
    account.status,
    capability,
    chatId,
    finish,
    launch,
    projectId,
    worktreeId,
  ]);

  const retryContinuation = useCallback((): void => {
    if (account.status === 'guest') {
      signIn();
      return;
    }
    if (account.status !== 'signed-in' || !account.accountId || !record) return;
    void bindTryItContinuation(
      { projectId, worktreeId, chatId },
      record.requestId,
      account.accountId,
    );
  }, [
    account.status,
    account.accountId,
    record,
    signIn,
    projectId,
    worktreeId,
    chatId,
  ]);

  const signedInKey =
    account.status === 'signed-in' && account.accountId
      ? account.accountId
      : null;
  const resumeAfterSetup = useCallback(
    (requestId: string): boolean => {
      if (signedInKey === null) return false;
      const before = readTryItContinuation(chatId);
      if (
        before?.requestId !== requestId ||
        before.status !== 'setup-required' ||
        !capability ||
        !isAccountGatedCapability(capability) ||
        !sameTryItCapability(before.capability, capability) ||
        (before.destinationAccountKey !== undefined &&
          before.destinationAccountKey !== signedInKey)
      )
        return false;
      const resumed = updateTryItContinuation(
        chatId,
        requestId,
        resumeTryItContinuationAfterSetup,
      );
      if (resumed?.status !== 'pending') return false;
      void bindTryItContinuation(
        { projectId, worktreeId, chatId },
        requestId,
        signedInKey,
      );
      return true;
    },
    [signedInKey, projectId, worktreeId, chatId, capability],
  );

  const recoverRequestId =
    record &&
    record.status !== 'completed' &&
    record.status !== 'setup-required'
      ? record.requestId
      : null;
  useEffect(() => {
    if (
      account.status !== 'signed-in' ||
      !account.accountId ||
      !recoverRequestId
    )
      return;
    void bindTryItContinuation(
      { projectId, worktreeId, chatId },
      recoverRequestId,
      account.accountId,
    );
  }, [
    account.status,
    account.accountId,
    projectId,
    worktreeId,
    chatId,
    recoverRequestId,
  ]);

  return {
    state,
    capability,
    promptSaved: record !== null,
    retry:
      record?.status === 'setup-required' && signedInKey !== null
        ? 'setup'
        : account.status === 'signed-in' ||
            (record?.failure !== undefined &&
              record.failure !== 'authentication-cancelled' &&
              record.failure !== 'authentication-failed')
          ? 'continuation'
          : 'authentication',
    signIn,
    retryContinuation,
    setupRequestId:
      signedInKey !== null &&
      record?.status === 'setup-required' &&
      capability !== null &&
      isAccountGatedCapability(capability) &&
      (state === 'setup-required' ||
        state === 'authorizing' ||
        state === 'retry')
        ? record.requestId
        : null,
    accountKey: signedInKey,
    resumeAfterSetup,
  };
}
