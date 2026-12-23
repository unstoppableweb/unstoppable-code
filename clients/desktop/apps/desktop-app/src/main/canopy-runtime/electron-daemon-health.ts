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

/**
 * Main's one record of whether the local background service can be reached
 * (CAN-5541), fed by the Electron daemon connection service and shared by
 * every consumer that reads through it. An interface-host adapter: no core
 * operation reports that the core itself can't be reached.
 */
export interface ElectronDaemonHealth {
  getStatus(): BackgroundServiceStatus;
  /** Completed outage/reconnect cycles; startup maintenance can re-arm lazily. */
  getRecoverySequence(): number;
  /** Returns its unsubscribe. Listeners see each change once, in order. */
  onStatusChanged(
    listener: (status: BackgroundServiceStatus) => void,
  ): () => void;
  /** The connection service's `onReachability`. */
  observe(event: ElectronDaemonReachability): void;
  /**
   * Whether a consumer currently reads through the service. With none,
   * connection events are ignored, but a failure already shown stays: a
   * closed lease is not proof the service recovered (CAN-7061). Only a reach
   * clears it; a hidden reconnect ends with its last lease.
   */
  setConsumerEnabled(
    consumer: BackgroundServiceConsumer,
    enabled: boolean,
  ): void;
  /** Whether a given consumer has enabled daemon routing. */
  isConsumerEnabled(consumer: BackgroundServiceConsumer): boolean;
  /**
   * One bounded Try again; concurrent calls share it. A no-op after `stop`,
   * once a restart is required, or with no enabled consumer and nothing
   * shown. `attempt` resolves true only when it holds a live lease: a reused
   * session can still be reconnecting.
   */
  retry(attempt: () => Promise<boolean>): Promise<BackgroundServiceStatus>;
  /**
   * An enabled consumer served a read in-process because the service
   * couldn't be reached. Shows the warning even when no connection event
   * did, and latches like that event would. A lost connection never shows
   * on its own: only its restart failing does.
   */
  noteFallback(
    consumer: BackgroundServiceConsumer,
    reason: BackgroundServiceUnreachableReason,
  ): void;
  /**
   * Whether consumers should skip contacting the service: a start, attach,
   * host or reconnect failure since the last reach. Spares each read a
   * respawn and up to a setup timeout. Try again lifts it while it runs; a
   * failed one re-arms it unless the service was reached meanwhile.
   */
  isLatched(): boolean;
  /**
   * A degraded startup handoff can recover only on the next app launch.
   * Shown at once, before any consumer such as Files is enabled, with the
   * handoff's failure code and closed launch facts for diagnostics.
   */
  requireRestart(
    handoff: BackgroundServiceHandoffFailure,
    launch?: BackgroundServiceLaunchFacts,
  ): void;
  /** Startup backup failed safely; no reachability latch or save restriction. */
  noteBackupWarning(reason: BackgroundServiceBackupWarning): void;
  /**
   * Whether the preference outbox keeps settings changes for the service
   * (CAN-8237). Advisory: no latch, retry or save restriction. Shown only
   * while the `preferences` consumer is enabled, so a save held before the
   * first attach attempt never flashes the notice.
   */
  noteSettingsHeld(held: boolean): void;
  noteOperationTrackingLost(lost: boolean): void;
  /**
   * Whether the service this app claimed answers with this computer's own
   * Claude login (CAN-10760). Advisory: no latch, retry or restriction.
   */
  noteOwnLogin(
    own: boolean,
    noticeId?: string,
    route?: AgentHostRoute,
    platform?: PlatformOperatingSystem,
  ): void;
  /**
   * The security software the bounded probe found after a launch was
   * blocked by a security policy. Shown only beside that reason; a reach
   * clears it, and a later block probes nothing new this launch.
   */
  noteSecurityTools(
    tools: readonly BackgroundServiceSecurityTool[],
    certain: boolean,
  ): void;
  /**
   * Whether the latest block's only evidence is a kill before ready, so a
   * security policy is likely, not certain. Such a block keeps the automatic
   * retry a timed-out setup started, and its copy hedges while no tool is
   * named. Noted before the block's `unreachable` event; a reach clears it.
   */
  noteSecurityPolicyLikely(likely: boolean): void;
  /** Recovery handoff: one-way latch; no Try again or late reach can lift it. */
  beginRecovery(): void;
  /** Aborted once recovery begins: the hold as a signal attaches run under. */
  readonly recovery: AbortSignal;
  /** The hard hold no session signal lifts; recovery before restart, then stop. */
  getHold(): ElectronDaemonHold;
  /** Moves each time a Try again or an automatic retry starts. */
  getRetrySequence(): number;
  /**
   * CAN-10106: the attempt main runs on its own after a setup timed out, so
   * a daemon that stalls and then answers again doesn't stay unreachable
   * until the person clicks Try again. Later attempts back off to every five
   * minutes. An automatic attempt keeps the notice and the latch as they
   * are, and a reach while it runs doesn't end the outage: only the attempt
   * resolving live does. A Try again that starts meanwhile joins it and
   * shows as running. `attempt` resolves true only when a new setup of its
   * own holds a live lease. Returns its unregister.
   */
  setAutomaticRetry(attempt: () => Promise<boolean>): () => void;
  /**
   * Quit entry: no automatic retry starts from here on, while existing
   * sessions keep serving the drains. Try again is unaffected.
   */
  endAutomaticRetry(): void;
  /** Quit: ignores every later event and retry. */
  stop(): void;
}

export interface ElectronDaemonHealthLog {
  /** Reason codes only, never an error message: those can name authorities. */
  warn(
    message: string,
    context: { reason: BackgroundServiceUnreachableReason },
  ): void;
  info(message: string): void;
}

/** Waits before each automatic retry of a timed-out setup; the last repeats. */
const AUTOMATIC_RETRY_DELAYS_MS = [15_000, 30_000, 60_000, 120_000, 300_000];
/** A reach that held this long before the next timeout starts the backoff over. */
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
  /** The reachability reason the first restart hold replaced (CAN-8317). */
  let firstReason: BackgroundServiceUnreachableReason | undefined;
  /** The reason the restart hold last showed: its own, not a cause. */
  let heldReason: BackgroundServiceUnreachableReason | undefined;
  let backupWarning: BackgroundServiceBackupWarning | undefined;
  let settingsKept = false;
  let trackingLost = false;
  let chatNoticeId: string | undefined;
  let chatAdvisory: 'own_login' | 'unavailable' | undefined;
  /** Replaced, never mutated, so the status keeps one reference per probe. */
  let securityTools: BackgroundServiceSecurityTool[] = [];
  let securityToolCertain = false;
  let securityPolicyLikely = false;
  /** The first latched failure kept hidden by the current `reconnecting`. */
  let hiddenReason: BackgroundServiceUnreachableReason | undefined;
  /** A hidden failure the last consumer turning off cleared, unreached. */
  let unprovenReason: BackgroundServiceUnreachableReason | undefined;
  /** Whether the running retry shows on the notice: a Try again's does. */
  let retryShown = false;
  let automaticAttempt: (() => Promise<boolean>) | undefined;
  let automaticTimer: ReturnType<typeof setTimeout> | undefined;
  let automaticFailures = 0;
  /** The running attempt is automatic: it alone decides the outage ended. */
  let automaticRunning = false;
  let automaticEnded = false;
  /** When the service was last reached, for telling a held reach from a flap. */
  let reachedAt: number | undefined;
  /**
   * A setup or reconnect timed out since the last reach. A stalled daemon
   * may answer again on its own, so automatic retries run until a reach,
   * even when a later attempt fails another way.
   */
  let timedOut = false;

  const update = (
    state: BackgroundServiceStatus['state'],
    retry: BackgroundServiceStatus['retry'],
    reason?: BackgroundServiceUnreachableReason,
  ): void => {
    if (state !== 'reconnecting') hiddenReason = undefined;
    const held = state === 'unavailable' && restartRequired;
    // A restart refuses a copied or moved data folder again (CAN-10339), so
    // no screen offers one; diagnostics still name the handoff's failure.
    const recovery =
      held &&
      reason !== 'data_folder_mismatch' &&
      handoffFailure !== 'data_folder_mismatch'
        ? 'restart_app'
        : undefined;
    const handoff = held ? handoffFailure : undefined;
    const launch = handoff ? handoffLaunch : undefined;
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
      } catch {
        // A failing listener never blocks the others or the connection.
      }
    }
  };
  const holdForRestart = (): void => {
    latched = true;
    cancelAutomaticRetry();
    // The hold shows its own reason; diagnostics keep the cause it replaced,
    // including one a hidden reconnect latched, even if its lease closed.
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
  // Connection events count while a consumer depends on them or Try again runs.
  const tracking = (): boolean => consumers.size > 0 || retrying !== undefined;
  const reached = (proven = true): void => {
    // A late connection cannot repair the already-settled W5 handoff.
    if (restartRequired) return holdForRestart();
    if (proven) unprovenReason = undefined;
    if (status.state !== 'ok') recoveries += 1;
    reaches += 1;
    latched = false;
    // An attach reaches the service before its first lease is granted, so a
    // reach alone doesn't reset the backoff: a lease that keeps timing out
    // would retry every 15 s.
    reachedAt = Date.now();
    timedOut = false;
    // A later block is a new one: its own evidence and probe name it.
    securityTools = [];
    securityToolCertain = false;
    securityPolicyLikely = false;
    syncAutomaticRetry();
    update('ok', 'idle');
  };
  /**
   * Whether `reason` replaces the shown status. Later attach failures don't
   * prove the blocking files were repaired or the data folder's access
   * removed, so a diagnosis stays until reached() clears it; a newer one
   * replaces it. Outside Try again, which reports its own
   * attempt, a lost daemon is the lease's to diagnose: another session's
   * attach failing during the restart, or after the lease gave up, only
   * latches. Its first latched diagnosis otherwise stays.
   */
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
    reconnectTimedOut = false,
  ): void => {
    if (!LATCHING_REASONS.has(reason)) return;
    latched = true;
    if (!timedOut && (reason === 'connect_timeout' || reconnectTimedOut)) {
      timedOut = true;
      if (reachedAt === undefined || Date.now() - reachedAt >= HELD_REACH_MS)
        automaticFailures = 0;
    }
    if (status.state === 'reconnecting') hiddenReason ??= reason;
  };
  const unreachable = (
    event: Extract<ElectronDaemonReachability, { kind: 'unreachable' }>,
  ): void => {
    const { reason, reconnectTimedOut } = event;
    latch(reason, reconnectTimedOut);
    if (replacesShown(reason)) update('unavailable', status.retry, reason);
    syncAutomaticRetry();
  };
  const cancelAutomaticRetry = (): void => {
    if (automaticTimer === undefined) return;
    clearTimeout(automaticTimer);
    automaticTimer = undefined;
  };
  // A diagnosis waits for the person to repair it, then click Try again.
  const automaticRetryAllowed = (): boolean =>
    timedOut &&
    latched &&
    automaticAttempt !== undefined &&
    !automaticEnded &&
    !stopped &&
    !restartRequired &&
    (status.reason === undefined ||
      !DIAGNOSED_UNREACHABLE_REASONS.has(status.reason) ||
      // A kill before ready may be memory pressure, so a timed-out setup's
      // retries go on; an exact block waits for IT and Try again.
      (status.reason === 'security_policy_blocked' && securityPolicyLikely));
  function syncAutomaticRetry(): void {
    if (!automaticRetryAllowed()) return cancelAutomaticRetry();
    if (automaticTimer !== undefined || retrying !== undefined) return;
    const delay =
      AUTOMATIC_RETRY_DELAYS_MS[
        Math.min(automaticFailures, AUTOMATIC_RETRY_DELAYS_MS.length - 1)
      ];
    automaticTimer = setTimeout(() => {
      automaticTimer = undefined;
      const attempt = automaticAttempt;
      if (attempt && retrying === undefined && automaticRetryAllowed())
        void run(attempt, true);
    }, delay);
    // A pending retry never keeps quit waiting.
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
      // A Try again joins an automatic attempt and shows it as its own. It
      // shares that attempt's result, and the latch stays set until it ends:
      // a window's own session is set up again on its next read once reached.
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
    // An automatic attempt keeps latch-gated reads failing fast: only its own
    // probe waits on a setup. Moving `tries` still lets each backed-off
    // `acquire` caller try one new setup, as a Try again does.
    if (!automatic) latched = false;
    if (retryShown) update(status.state, 'running', status.reason);
    const pending = (async (): Promise<BackgroundServiceStatus> => {
      let live = false;
      try {
        // Deferred, so `retrying` is set before even a synchronous throw ends it.
        live = await Promise.resolve().then(() =>
          restartRequired ? false : attempt(),
        );
      } catch {
        // The attempt's own unreachable event already set the reason; a
        // refusal from a reached service leaves nothing to show.
      }
      retrying = undefined;
      automaticRunning = false;
      if (stopped || restartRequired) return status;
      if (live) {
        automaticFailures = 0;
        reached();
      } else {
        if (wasLatched && reaches === reachesBefore) latched = true;
        if (automatic) automaticFailures += 1;
        // An attempt nobody asked for leaves the notice as it was.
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
          // An attach reaches the service before its first lease; while an
          // automatic attempt runs, only that attempt resolving live proves
          // the stall ended.
          if (automaticRunning) return;
          return reached();
        case 'lost':
          // Hidden while the lease restarts the daemon (a crash, an idle
          // exit): Mike, q-13 GA3-1. The lease giving up reports
          // `reconnect_failed`: at once for a failure it never retries, by
          // its 30 s delivery bound for a retried or hung one.
          if (status.state === 'ok') update('reconnecting', status.retry);
          return;
        case 'abandoned':
          // No lease is left to finish the restart it was hiding: show what
          // latched meanwhile, else as when the last consumer turns off.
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
      // A real loss reported `lost` first, so the restart decides; from `ok`,
      // the session closed on its own or the lease already replaced it.
      if (reason === 'connection_lost') return;
      // The connection event usually came first; its reason stays.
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
      // One bounded classification per launch, not one event per durability retry.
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
      // Helpers can be daemon-hosted while the desktop still serves chats.
      // Daemon custody can verify the login for Claude turns only on Linux.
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
    requireRestart(handoff, launch): void {
      if (stopped) return;
      restartRequired = true;
      // The handoff settles once per launch; its first code and facts stay.
      if (handoffFailure === undefined) {
        handoffFailure = handoff;
        handoffLaunch = launch;
      }
      // The failed handoff already closed its lease; Files may never open.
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
      // No lease is left to finish the restart it was hiding. Its latched
      // failure stays a restart hold's cause: the service wasn't reached.
      else if (consumers.size === 0 && status.state === 'reconnecting') {
        unprovenReason = hiddenReason ?? unprovenReason;
        reached(false);
      }
      // The `preferences` consumer gates the held settings changes it shows.
      else update(status.state, status.retry, status.reason);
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

/** The one record every consumer of the Electron daemon connections shares. */
export function getElectronDaemonHealth(): ElectronDaemonHealth {
  health ??= createElectronDaemonHealth({
    warn: logMainProcessWarn,
    info: logMainProcessInfo,
  });
  return health;
}
