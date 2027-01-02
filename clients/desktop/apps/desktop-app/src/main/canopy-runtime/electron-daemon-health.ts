import { isDeepStrictEqual } from 'node:util';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  selectAgentHostRoute,
  type AgentHostRoute,
} from '@canopy/desktop-shared/node/agent-host-route/selector';
import {
  INITIAL_BACKGROUND_SERVICE_STATUS,
  type BackgroundServiceConsumer,
  type BackgroundServiceBackupWarning,
  type BackgroundServiceHandoffFailure,
  type BackgroundServiceLaunchFacts,
  type BackgroundServiceOwnerRefusal,
  type BackgroundServiceSecurityTool,
  type BackgroundServiceStatus,
  type BackgroundServiceUnreachableReason,
} from '@canopy/desktop-shared/lib/background-service-status';
import {
  logMainProcessInfo,
  logMainProcessWarn,
} from '../lib/main-process-logging';
import {
  DIAGNOSED_UNREACHABLE_REASONS,
  LATCHING_UNREACHABLE_REASONS as LATCHING_REASONS,
  type ElectronDaemonHold,
  type ElectronDaemonReachability,
} from './electron-daemon-connection';

export interface ElectronDaemonHealth {
  getStatus(): BackgroundServiceStatus;
  getRecoverySequence(): number;
  onStatusChanged(
    listener: (status: BackgroundServiceStatus) => void,
  ): () => void;
  observe(event: ElectronDaemonReachability): void;
  setConsumerEnabled(
    consumer: BackgroundServiceConsumer,
    enabled: boolean,
  ): void;
  isConsumerEnabled(consumer: BackgroundServiceConsumer): boolean;
  retry(attempt: () => Promise<boolean>): Promise<BackgroundServiceStatus>;
  noteFallback(
    consumer: BackgroundServiceConsumer,
    reason: BackgroundServiceUnreachableReason,
  ): void;
  isLatched(): boolean;
  requireRestart(
    handoff: BackgroundServiceHandoffFailure,
    launch?: BackgroundServiceLaunchFacts,
  ): void;
  noteBackupWarning(reason: BackgroundServiceBackupWarning): void;
  noteSettingsHeld(held: boolean): void;
  noteOperationTrackingLost(lost: boolean): void;
  noteOwnerRefusal?(refusal: BackgroundServiceOwnerRefusal | undefined): void;
  noteOwnLogin(
    own: boolean,
    noticeId?: string,
    route?: AgentHostRoute,
    platform?: PlatformOperatingSystem,
  ): void;
  noteSecurityTools(
    tools: readonly BackgroundServiceSecurityTool[],
    certain: boolean,
  ): void;
  noteSecurityPolicyLikely(likely: boolean): void;
  beginRecovery(): void;
  readonly recovery: AbortSignal;
  getHold(): ElectronDaemonHold;
  getRetrySequence(): number;
  setAutomaticRetry(attempt: () => Promise<boolean>): () => void;
  retryNow(): void;
  endAutomaticRetry(): void;
  stop(): void;
}

export interface ElectronDaemonHealthLog {
  warn(
    message: string,
    context: { reason: BackgroundServiceUnreachableReason },
  ): void;
  info(message: string): void;
}

const AUTOMATIC_RETRY_DELAYS_MS = [15_000, 30_000, 60_000, 120_000, 300_000];
const HELD_REACH_MS = 300_000;

export function createElectronDaemonHealth(
  log: ElectronDaemonHealthLog,
): ElectronDaemonHealth {
  let status: BackgroundServiceStatus = INITIAL_BACKGROUND_SERVICE_STATUS;
  const listeners = new Set<(status: BackgroundServiceStatus) => void>();
  const consumers = new Set<BackgroundServiceConsumer>();
  let retrying: Promise<BackgroundServiceStatus> | undefined;
  let stopped = false;
  const recovery = new AbortController();
  let tries = 0;
  let latched = false;
  let reaches = 0;
  let recoveries = 0;
  let restartRequired = false;
  let handoffFailure: BackgroundServiceHandoffFailure | undefined;
  let handoffLaunch: BackgroundServiceLaunchFacts | undefined;
  let attemptLaunch: BackgroundServiceLaunchFacts | undefined;
  let firstReason: BackgroundServiceUnreachableReason | undefined;
  let heldReason: BackgroundServiceUnreachableReason | undefined;
  let backupWarning: BackgroundServiceBackupWarning | undefined;
  let settingsKept = false;
  let trackingLost = false;
  let ownerRefusal: BackgroundServiceOwnerRefusal | undefined;
  let chatNoticeId: string | undefined;
  let chatAdvisory: 'own_login' | 'unavailable' | undefined;
  let securityTools: BackgroundServiceSecurityTool[] = [];
  let securityToolCertain = false;
  let securityPolicyLikely = false;
  let hiddenReason: BackgroundServiceUnreachableReason | undefined;
  let unprovenReason: BackgroundServiceUnreachableReason | undefined;
  let retryShown = false;
  let requestedAttempt: (() => Promise<boolean>) | undefined;
  let automaticAttempt: (() => Promise<boolean>) | undefined;
  let automaticTimer: ReturnType<typeof setTimeout> | undefined;
  let automaticFailures = 0;
  let automaticRunning = false;
  let automaticEnded = false;
  let reachedAt: number | undefined;
  let mayRecover = false;

  const update = (
    state: BackgroundServiceStatus['state'],
    retry: BackgroundServiceStatus['retry'],
    reason?: BackgroundServiceUnreachableReason,
  ): void => {
    if (state !== 'reconnecting') hiddenReason = undefined;
    const held = state === 'unavailable' && restartRequired;
    const recovery =
      held &&
      reason !== 'data_folder_mismatch' &&
      handoffFailure !== 'data_folder_mismatch'
        ? 'restart_app'
        : undefined;
    const handoff = held ? handoffFailure : undefined;
    const launch = handoff
      ? handoffLaunch
      : state === 'unavailable'
        ? attemptLaunch
        : undefined;
    const first = held ? firstReason : undefined;
    const settingsHeld =
      settingsKept && consumers.has('preferences') ? true : undefined;
    const operationTrackingLost = trackingLost ? true : undefined;
    const ownLogin = chatAdvisory === 'own_login' ? true : undefined;
    const serviceChatsUnavailable =
      chatAdvisory === 'unavailable' ? true : undefined;
    const blocked =
      state === 'unavailable' &&
      reason === 'security_policy_blocked' &&
      securityTools.length > 0;
    const tools = blocked ? securityTools : undefined;
    const toolCertain = blocked && securityToolCertain ? true : undefined;
    const policyLikely =
      state === 'unavailable' &&
      reason === 'security_policy_blocked' &&
      securityPolicyLikely
        ? true
        : undefined;
    if (
      state === status.state &&
      reason === status.reason &&
      retry === status.retry &&
      recovery === status.recovery &&
      handoff === status.handoff &&
      first === status.firstReason &&
      launch === status.launch &&
      backupWarning === status.backupWarning &&
      settingsHeld === status.settingsHeld &&
      operationTrackingLost === status.operationTrackingLost &&
      ownerRefusal === status.ownerRefusal &&
      ownLogin === status.ownLogin &&
      chatNoticeId === status.chatNoticeId &&
      serviceChatsUnavailable === status.serviceChatsUnavailable &&
      tools === status.securityTools &&
      toolCertain === status.securityToolCertain &&
      policyLikely === status.securityPolicyLikely
    )
      return;
    const previous = status;
    status = {
      state,
      ...(reason && { reason }),
      retry,
      ...(recovery && { recovery }),
      ...(handoff && { handoff }),
      ...(first && { firstReason: first }),
      ...(launch && { launch }),
      ...(backupWarning && { backupWarning }),
      ...(settingsHeld && { settingsHeld }),
      ...(operationTrackingLost && { operationTrackingLost }),
      ...(ownerRefusal && { ownerRefusal }),
      ...(ownLogin && { ownLogin }),
      ...(chatNoticeId && { chatNoticeId }),
      ...(serviceChatsUnavailable && { serviceChatsUnavailable }),
      ...(tools && { securityTools: tools }),
      ...(toolCertain && { securityToolCertain: toolCertain }),
      ...(policyLikely && { securityPolicyLikely: policyLikely }),
      sequence: previous.sequence + 1,
    };
    if (status.reason && status.reason !== previous.reason)
      log.warn('Background service unavailable', { reason: status.reason });
    else if (previous.state === 'unavailable' && status.state === 'ok')
      log.info('Background service reachable again');
    for (const listener of Array.from(listeners)) {
      try {
        listener(status);
      } catch {}
    }
  };
  const holdForRestart = (): void => {
    latched = true;
    cancelAutomaticRetry();
    const cause =
      status.state === 'unavailable'
        ? status.reason
        : (hiddenReason ?? unprovenReason);
    if (cause !== undefined && cause !== heldReason) firstReason ??= cause;
    heldReason =
      status.reason && DIAGNOSED_UNREACHABLE_REASONS.has(status.reason)
        ? status.reason
        : handoffFailure === 'data_folder_shared' ||
            handoffFailure === 'security_policy_blocked' ||
            handoffFailure === 'data_folder_mismatch'
          ? handoffFailure
          : 'start_failed';
    update('unavailable', 'idle', heldReason);
  };
  const tracking = (): boolean => consumers.size > 0 || retrying !== undefined;
  const reached = (proven = true): void => {
    if (restartRequired) return holdForRestart();
    if (proven) unprovenReason = undefined;
    if (status.state !== 'ok') recoveries += 1;
    reaches += 1;
    latched = false;
    reachedAt = Date.now();
    mayRecover = false;
    attemptLaunch = undefined;
    securityTools = [];
    securityToolCertain = false;
    securityPolicyLikely = false;
    syncAutomaticRetry();
    update('ok', 'idle');
  };
  const replacesShown = (
    reason: BackgroundServiceUnreachableReason,
  ): boolean => {
    if (DIAGNOSED_UNREACHABLE_REASONS.has(reason)) return true;
    if (status.reason && DIAGNOSED_UNREACHABLE_REASONS.has(status.reason))
      return false;
    if (reason === 'reconnect_failed' || retrying !== undefined) return true;
    if (status.state === 'reconnecting') return false;
    return status.reason === undefined || !LATCHING_REASONS.has(status.reason);
  };
  const latch = (
    reason: BackgroundServiceUnreachableReason,
    mayPass = false,
  ): void => {
    if (!LATCHING_REASONS.has(reason)) return;
    const known = hiddenReason ?? status.reason;
    const unexplained =
      reason === 'host_unavailable' &&
      (known === undefined || known === reason);
    latched = true;
    const passing = mayPass && (reason !== 'start_failed' || reaches > 0);
    if (
      !mayRecover &&
      (reason === 'connect_timeout' || unexplained || passing)
    ) {
      mayRecover = true;
      if (reachedAt === undefined || Date.now() - reachedAt >= HELD_REACH_MS)
        automaticFailures = 0;
    }
    if (status.state === 'reconnecting') hiddenReason ??= reason;
  };
  const unreachable = (
    event: Extract<ElectronDaemonReachability, { kind: 'unreachable' }>,
  ): void => {
    const { reason, mayPass, launch } = event;
    if (!isDeepStrictEqual(launch, attemptLaunch)) attemptLaunch = launch;
    latch(reason, mayPass);
    if (replacesShown(reason)) update('unavailable', status.retry, reason);
    syncAutomaticRetry();
  };
  const cancelAutomaticRetry = (): void => {
    if (automaticTimer === undefined) return;
    clearTimeout(automaticTimer);
    automaticTimer = undefined;
  };
  const automaticRetryAllowed = (): boolean =>
    mayRecover &&
    latched &&
    automaticAttempt !== undefined &&
    !automaticEnded &&
    !stopped &&
    !restartRequired &&
    (status.reason === undefined ||
      !DIAGNOSED_UNREACHABLE_REASONS.has(status.reason) ||
      (status.reason === 'security_policy_blocked' && securityPolicyLikely));
  const runAutomaticRetry = (): void => {
    const attempt = automaticAttempt;
    if (attempt && retrying === undefined && automaticRetryAllowed())
      void run(attempt, true);
  };
  function syncAutomaticRetry(): void {
    if (!automaticRetryAllowed()) return cancelAutomaticRetry();
    if (automaticTimer !== undefined || retrying !== undefined) return;
    const delay =
      AUTOMATIC_RETRY_DELAYS_MS[
        Math.min(automaticFailures, AUTOMATIC_RETRY_DELAYS_MS.length - 1)
      ];
    automaticTimer = setTimeout(() => {
      automaticTimer = undefined;
      runAutomaticRetry();
    }, delay);
    automaticTimer.unref();
  }
  function run(
    attempt: () => Promise<boolean>,
    automatic: boolean,
  ): Promise<BackgroundServiceStatus> {
    if (
      stopped ||
      restartRequired ||
      (consumers.size === 0 && status.state !== 'unavailable')
    )
      return Promise.resolve(status);
    if (retrying) {
      if (!automatic && automaticRunning) requestedAttempt = attempt;
      if (!automatic && !retryShown) {
        retryShown = true;
        update(status.state, 'running', status.reason);
      }
      return retrying;
    }
    cancelAutomaticRetry();
    tries += 1;
    retryShown = !automatic;
    automaticRunning = automatic;
    const wasLatched = latched;
    const reachesBefore = reaches;
    if (!automatic) latched = false;
    if (retryShown) update(status.state, 'running', status.reason);
    const pending = (async (): Promise<BackgroundServiceStatus> => {
      let live = false;
      try {
        live = await Promise.resolve().then(() =>
          restartRequired ? false : attempt(),
        );
      } catch {}
      automaticRunning = false;
      const requested = requestedAttempt;
      requestedAttempt = undefined;
      if (!live && requested && !stopped && !restartRequired) {
        tries += 1;
        latched = false;
        try {
          live = await requested();
        } catch {}
      }
      retrying = undefined;
      if (stopped || restartRequired) return status;
      if (live) {
        automaticFailures = 0;
        reached();
      } else {
        if (wasLatched && reaches === reachesBefore) latched = true;
        if (automatic) automaticFailures += 1;
        if (retryShown)
          update(
            status.state,
            status.state === 'unavailable' ? 'failed' : 'idle',
            status.reason,
          );
        syncAutomaticRetry();
      }
      return status;
    })();
    retrying = pending;
    return pending;
  }

  return {
    getStatus: () => status,
    getRecoverySequence: () => recoveries,
    onStatusChanged(listener): () => void {
      listeners.add(listener);
      return (): void => {
        listeners.delete(listener);
      };
    },
    observe(event): void {
      if (stopped || !tracking()) return;
      switch (event.kind) {
        case 'reached':
          if (automaticRunning) return;
          return reached();
        case 'lost':
          if (status.state === 'ok') update('reconnecting', status.retry);
          return;
        case 'abandoned':
          if (status.state !== 'reconnecting') return;
          if (!latched) return reached(false);
          return update(
            'unavailable',
            status.retry,
            hiddenReason ?? 'reconnect_failed',
          );
        case 'unreachable':
          return unreachable(event);
      }
    },
    noteFallback(consumer, reason): void {
      if (stopped || !consumers.has(consumer)) return;
      latch(reason);
      if (reason === 'connection_lost') return;
      if (status.state !== 'unavailable' && replacesShown(reason))
        update('unavailable', status.retry, reason);
      syncAutomaticRetry();
    },
    isLatched: () => latched,
    recovery: recovery.signal,
    getHold: () =>
      recovery.signal.aborted
        ? 'recovery'
        : restartRequired
          ? 'restart_required'
          : stopped
            ? 'stopped'
            : 'none',
    getRetrySequence: () => tries,
    retryNow(): void {
      if (automaticTimer === undefined) return;
      automaticFailures = 0;
      runAutomaticRetry();
    },
    endAutomaticRetry(): void {
      automaticEnded = true;
      cancelAutomaticRetry();
    },
    setAutomaticRetry(attempt): () => void {
      automaticAttempt = attempt;
      syncAutomaticRetry();
      return (): void => {
        if (automaticAttempt !== attempt) return;
        automaticAttempt = undefined;
        cancelAutomaticRetry();
      };
    },
    noteBackupWarning(reason): void {
      if (stopped || backupWarning !== undefined) return;
      backupWarning = reason;
      log.info(
        `Startup backup incomplete (${reason}); continuing with daemon authority`,
      );
      update(status.state, status.retry, status.reason);
    },
    noteSettingsHeld(held): void {
      if (stopped || held === settingsKept) return;
      settingsKept = held;
      update(status.state, status.retry, status.reason);
    },
    noteSecurityTools(tools, certain): void {
      if (stopped) return;
      securityTools = tools.slice();
      securityToolCertain = certain && tools.length > 0;
      update(status.state, status.retry, status.reason);
    },
    noteSecurityPolicyLikely(likely): void {
      if (stopped || likely === securityPolicyLikely) return;
      securityPolicyLikely = likely;
      update(status.state, status.retry, status.reason);
      syncAutomaticRetry();
    },
    noteOwnLogin(
      own,
      noticeId,
      route = selectAgentHostRoute(),
      platform = hostPlatformOperatingSystem(),
    ): void {
      const next =
        !own || route !== 'daemon'
          ? undefined
          : platform === 'linux'
            ? 'own_login'
            : 'unavailable';
      const nextId = next ? noticeId : undefined;
      if (stopped || (next === chatAdvisory && nextId === chatNoticeId)) return;
      chatNoticeId = nextId;
      chatAdvisory = next;
      update(status.state, status.retry, status.reason);
    },
    noteOperationTrackingLost(lost): void {
      if (stopped || lost === trackingLost) return;
      trackingLost = lost;
      update(status.state, status.retry, status.reason);
    },
    noteOwnerRefusal(refusal): void {
      if (stopped || refusal === ownerRefusal) return;
      ownerRefusal = refusal;
      update(status.state, status.retry, status.reason);
    },
    requireRestart(handoff, launch): void {
      if (stopped) return;
      restartRequired = true;
      if (handoffFailure === undefined) {
        handoffFailure = handoff;
        handoffLaunch = launch;
      }
      holdForRestart();
    },
    beginRecovery(): void {
      recovery.abort();
      latched = true;
      stopped = true;
      cancelAutomaticRetry();
      trackingLost = false;
      update(status.state, status.retry, status.reason);
    },
    setConsumerEnabled(consumer, enabled): void {
      if (enabled) consumers.add(consumer);
      else consumers.delete(consumer);
      if (stopped) return;
      if (restartRequired) holdForRestart();
      else if (consumers.size === 0 && status.state === 'reconnecting') {
        unprovenReason = hiddenReason ?? unprovenReason;
        reached(false);
      } else update(status.state, status.retry, status.reason);
    },
    isConsumerEnabled(consumer): boolean {
      return consumers.has(consumer);
    },
    retry(attempt): Promise<BackgroundServiceStatus> {
      return run(attempt, false);
    },
    stop(): void {
      stopped = true;
      cancelAutomaticRetry();
      trackingLost = false;
      update(status.state, status.retry, status.reason);
    },
  };
}

let health: ElectronDaemonHealth | undefined;

export function getElectronDaemonHealth(): ElectronDaemonHealth {
  health ??= createElectronDaemonHealth({
    warn: logMainProcessWarn,
    info: logMainProcessInfo,
  });
  return health;
}
