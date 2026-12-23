import {
  securityToolName,
  type BackgroundServiceSecurityTool,
  type BackgroundServiceStatus,
  type W5RecoveryStatus,
} from '@canopy/protocol/remote-control/shell';

export interface BackgroundServiceNoticeCopy {
  readonly title: string;
  readonly message: string;
}

export const BACKGROUND_SERVICE_RESTART_LABEL = 'Restart app';
export const BACKGROUND_SERVICE_RESTARTING_LABEL = 'Restarting…';
export const BACKGROUND_SERVICE_COPY_DIAGNOSTICS_LABEL = 'Copy diagnostics';
export const BACKGROUND_SERVICE_COPY_IT_DETAILS_LABEL = 'Copy details for IT';
export const BACKGROUND_SERVICE_IT_HELP_LABEL = 'What IT needs to allow';
export const STARTUP_BACKUP_NOTICE_TITLE = "Couldn't finish the startup backup";
// B2 keeps saves enabled, but does not repair damaged records or promise a backup.
export const STARTUP_BACKUP_NOTICE_MESSAGE =
  'The background service is available, and workspace saves remain enabled. Some damaged records may still fail to save; the app retries the backup next launch.';
export const STARTUP_BACKUP_NOTICE_DISMISS_LABEL =
  'Dismiss startup backup notice';
// CAN-8237: the outbox keeps every change durably and sends it on reconnect.
export const SETTINGS_HELD_MESSAGE =
  'Settings changes are kept and saved when the background service is ready.';
export const SETTINGS_HELD_NOTICE_TITLE = 'Waiting for the background service';
// Q3 (b): the app waits for the earlier version's service itself, so no Restart app.
export const SETTINGS_HELD_NOTICE_MESSAGE = `${SETTINGS_HELD_MESSAGE} No action is needed.`;
export const SETTINGS_HELD_NOTICE_DISMISS_LABEL =
  'Dismiss settings changes notice';
// CAN-9518: the operation ledger's event stream is recovering on its own. The
// impact, not a claim that the service is offline or every call fails.
export const OPERATION_TRACKING_LOST_MESSAGE =
  'Scheduled workflows and new runs may not start while the app reconnects.';
export const OPERATION_TRACKING_LOST_NOTICE_TITLE =
  'Restoring operation tracking';
// No Try again: the app retries with backoff by itself.
export const OPERATION_TRACKING_LOST_NOTICE_MESSAGE = `${OPERATION_TRACKING_LOST_MESSAGE} It will keep trying automatically.`;
export const OPERATION_TRACKING_LOST_NOTICE_DISMISS_LABEL =
  'Dismiss operation tracking notice';

// CAN-10760: a service that was started without the app and claimed since. It
// is Claude's own login, never the person's Cloud account, that pays.
export const OWN_LOGIN_NOTICE_TITLE = "Chats use this computer's Claude login";
export const OWN_LOGIN_NOTICE_MESSAGE =
  "The background service was started on its own, outside the app. Until it stops, its chats use the Claude login on this computer, and organization chats can't run.";
export const OWN_LOGIN_NOTICE_ELSEWHERE_TITLE =
  "Chats use the paired computer's Claude login";
export const OWN_LOGIN_NOTICE_ELSEWHERE_MESSAGE =
  "The background service on the paired computer was started on its own, outside the app. Until it stops, its chats use the Claude login on that computer, and organization chats can't run.";
export const SERVICE_CHATS_UNAVAILABLE_TITLE = 'Claude chats are unavailable';
export const SERVICE_CHATS_UNAVAILABLE_MESSAGE =
  "The background service started outside the app. It can't run Claude chats on this computer.";
export const SERVICE_CHATS_UNAVAILABLE_ELSEWHERE_MESSAGE =
  "The background service started outside the app. It can't run Claude chats on the paired computer.";
export const OWN_LOGIN_NOTICE_DISMISS_LABEL = 'Dismiss Claude login notice';

/** Names joined for a sentence: "A", "A or B", "A, B or C". */
function namesOr(tools: readonly BackgroundServiceSecurityTool[]): string {
  const names = tools.map(securityToolName);
  if (names.length <= 1) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} or ${names[names.length - 1]}`;
}

/**
 * The copy while the computer's security policy blocks the background
 * service. Try again or a restart can't help until IT allows the app, so the
 * next step names IT first. A tool is named as it "appears to be" unless its
 * own verdict, or the launch error, says so.
 */
export function securityPolicyNoticeCopy(input: {
  readonly retry: 'idle' | 'running' | 'failed';
  readonly recovery?: 'restart_app';
  readonly restartUnavailable?: boolean;
  readonly elsewhere?: boolean;
  readonly tools?: readonly BackgroundServiceSecurityTool[];
  readonly certain?: boolean;
  /**
   * The only evidence is a kill before ready. With no tool named the copy
   * says a security policy is the likely cause, since memory pressure can do
   * the same, and keeps Try again first.
   */
  readonly likely?: boolean;
}): BackgroundServiceNoticeCopy {
  const { elsewhere = false, tools = [] } = input;
  if (input.likely && tools.length === 0) {
    const retryStep = elsewhere
      ? input.recovery === 'restart_app'
        ? 'Restart the app there'
        : 'Click Try again in the app there'
      : input.recovery === 'restart_app'
        ? input.restartUnavailable
          ? 'Quit and reopen the app'
          : 'Restart the app'
        : 'Click Try again';
    const whose = elsewhere ? "the paired computer's" : "your computer's";
    return {
      title:
        input.retry === 'failed'
          ? "Still couldn't start the background service"
          : "Couldn't start the background service",
      message: `Something stopped the app's background service as it started, most likely ${whose} security policy, so messages can't be sent and files may not load. ${retryStep}. If it keeps happening, ask your IT team to allow the app.`,
    };
  }
  const nextStep = elsewhere
    ? input.recovery === 'restart_app'
      ? 'restart the app there'
      : 'click Try again in the app there'
    : input.recovery === 'restart_app'
      ? input.restartUnavailable
        ? 'quit and reopen the app'
        : 'restart the app'
      : 'click Try again';
  const whose = elsewhere ? "The paired computer's" : "Your computer's";
  const tool =
    tools.length === 0
      ? ''
      : input.certain
        ? ` ${namesOr(tools)} is blocking it.`
        : ` The security software appears to be ${namesOr(tools)}.`;
  return {
    title:
      input.retry === 'failed'
        ? 'Still blocked by a security policy'
        : 'Blocked by a security policy',
    message: `${whose} security policy is blocking the app's background service, so messages can't be sent and files may not load.${tool} Ask your IT team to allow the app, then ${nextStep}.`,
  };
}

/**
 * The copy while the background service refuses this computer's data folder,
 * as after a copy or move from another install (CAN-10339). Every start
 * refuses the same way, so the copy says a restart won't fix it and offers no
 * Try again; Copy diagnostics names the evidence.
 */
export function dataFolderMismatchNoticeCopy(input: {
  readonly retry: 'idle' | 'running' | 'failed';
  readonly elsewhere?: boolean;
}): BackgroundServiceNoticeCopy {
  return {
    title:
      input.retry === 'failed'
        ? "Still couldn't start the background service"
        : "Couldn't start the background service",
    message: input.elsewhere
      ? "The paired computer's data folder appears to have been copied or moved from another install, or its records can't be read. Restarting the app won't fix this."
      : "The app's data folder appears to have been copied or moved from another install, or its records can't be read. Restarting won't fix this, so copy the diagnostics and contact support.",
  };
}

/**
 * Whether Try again can help. Every start refuses a copied or moved data
 * folder, so no screen offers it then (CAN-10339).
 */
export const backgroundServiceRetryHelps = (
  status: BackgroundServiceStatus,
): boolean => status.reason !== 'data_folder_mismatch';

/** The CLI command that moves an earlier run's endpoint files aside (CAN-5957). */
export function backgroundServiceRepairCommand(cliName: string): string {
  return `${cliName} daemon repair-endpoint`;
}

/**
 * The copy for the card the host shows while the local background service
 * can't be reached (CAN-5541), by the state of the latest Try again: `failed`
 * once one ended without reaching it. Static copy only: no path, error
 * message or authority id, so replay and autocapture stay safe.
 *
 * `elsewhere`: this host can't run the next step (Remote Control); the copy
 * sends the person to the app on the computer that runs the service.
 *
 * `dataFolderShared`: another account can reach this computer's data folder
 * (CAN-7917). Only the computer that runs the service gets this copy, and
 * the host shows the folder beside it.
 */
export function backgroundServiceNoticeCopy(
  retry: 'idle' | 'running' | 'failed',
  recovery?: 'restart_app',
  restartUnavailable = false,
  repairCommand?: string,
  elsewhere = false,
  dataFolderShared = false,
): BackgroundServiceNoticeCopy {
  if (dataFolderShared && !elsewhere) {
    // Removing the access comes first: a restart or retry alone repeats the refusal.
    const nextStep =
      recovery === 'restart_app'
        ? restartUnavailable
          ? 'quit and reopen the app. Save any unsaved changes first.'
          : 'restart the app. Workspace records stay read-only until then.'
        : 'click Try again.';
    return {
      title:
        retry === 'failed'
          ? "Still couldn't start the background service"
          : "Couldn't start the background service",
      message: `The app's data folder is shared with another account. Remove the other account's access to it, then ${nextStep}`,
    };
  }
  if (repairCommand !== undefined) {
    if (!repairCommand.trim())
      throw new Error('A nonempty repair command is required.');
    const nextStep = elsewhere
      ? recovery === 'restart_app'
        ? 'restart the app there'
        : 'click Try again in the app there'
      : recovery === 'restart_app'
        ? restartUnavailable
          ? 'quit and reopen the app. Save any unsaved changes first'
          : 'restart the app'
        : 'click Try again';
    return {
      title:
        retry === 'failed'
          ? "Still couldn't reach the background service"
          : "Couldn't reach the background service",
      message: elsewhere
        ? `Files left by an earlier run are blocking it. On the paired computer, run ${repairCommand} in a terminal, then ${nextStep}.`
        : `Files left by an earlier run are blocking it. Run ${repairCommand} in a terminal, then ${nextStep}.`,
    };
  }
  // The W5 startup handoff is one-shot; only a new launch can recover it.
  if (recovery === 'restart_app')
    return {
      title: "Couldn't start the background service",
      message: elsewhere
        ? 'Restart the app on the paired computer. Workspace records stay read-only until then.'
        : restartUnavailable
          ? 'Quit and reopen the app to start the background service. Save any unsaved changes first.'
          : 'Restart the app to start the background service. Workspace records stay read-only until then.',
    };
  const where = elsewhere
    ? ' To retry, click Try again in the app on the paired computer.'
    : '';
  return retry === 'failed'
    ? {
        title: "Still couldn't reach the background service",
        message: elsewhere
          ? `Files and folders may not load.${where}`
          : 'Files and folders may not load. Try again in a moment.',
      }
    : {
        title: "Couldn't reach the background service",
        message: `Files and folders may not load.${where}`,
      };
}

/**
 * The notice's copy for a status that can't reach the service, the one
 * choice the shared notice and the desktop startup screen both make: the
 * data folder copy for `data_folder_mismatch`, the security policy copy for
 * `security_policy_blocked`, else the outage copy.
 */
export function backgroundServiceUnavailableCopy(
  status: BackgroundServiceStatus,
  options: {
    readonly restartUnavailable?: boolean;
    /** Shown only for `endpoint_repair_required`. */
    readonly repairCommand?: string;
    readonly elsewhere?: boolean;
  } = {},
): BackgroundServiceNoticeCopy {
  const { restartUnavailable = false, elsewhere = false } = options;
  if (status.reason === 'data_folder_mismatch')
    return dataFolderMismatchNoticeCopy({ retry: status.retry, elsewhere });
  if (status.reason === 'security_policy_blocked')
    return securityPolicyNoticeCopy({
      retry: status.retry,
      ...(status.recovery && { recovery: status.recovery }),
      restartUnavailable,
      elsewhere,
      ...(status.securityTools && { tools: status.securityTools }),
      certain: status.securityToolCertain === true,
      likely: status.securityPolicyLikely === true,
    });
  return backgroundServiceNoticeCopy(
    status.retry,
    status.recovery,
    restartUnavailable,
    status.reason === 'endpoint_repair_required'
      ? options.repairCommand
      : undefined,
    elsewhere,
    status.reason === 'data_folder_shared',
  );
}

/**
 * The notice's copy action: Copy details for IT while a security policy
 * blocks the service and the host supplied its local IT text, with the
 * diagnostics appended; else Copy diagnostics.
 */
export function backgroundServiceCopyAction(input: {
  readonly status: BackgroundServiceStatus;
  readonly recovery?: W5RecoveryStatus;
  readonly place: 'this-computer' | 'remote-control';
  readonly itDetails?: string;
}): {
  readonly label: string;
  readonly value: string;
  readonly forIt: boolean;
} {
  const diagnostics = backgroundServiceDiagnostics(input);
  return input.status.reason === 'security_policy_blocked' &&
    input.place === 'this-computer' &&
    input.itDetails !== undefined
    ? {
        label: BACKGROUND_SERVICE_COPY_IT_DETAILS_LABEL,
        value: `${input.itDetails}\n\n${diagnostics}`,
        forIt: true,
      }
    : {
        label: BACKGROUND_SERVICE_COPY_DIAGNOSTICS_LABEL,
        value: diagnostics,
        forIt: false,
      };
}

const RECOVERY_TARGET_CATEGORIES = [
  'journals',
  'log',
  'file',
  'reservation',
  'commit',
] as const;

/** The degraded handoff's closed launch facts, one line each, in a fixed order. */
function launchLines(launch: BackgroundServiceStatus['launch']): string[] {
  if (!launch) return [];
  const facts: ReadonlyArray<readonly [string, string | number | undefined]> = [
    ['Startup handoff stage', launch.stage],
    ['Startup error kind', launch.errorKind],
    ['Startup refusal', launch.refusal],
    ['Startup operation', launch.operation],
    ['Startup privacy cause', launch.privacy],
    ['Startup port error kind', launch.portKind],
    ['Startup errno', launch.errno],
    ['Startup exit code', launch.exitCode],
    ['Startup signal', launch.signal],
    ['Startup native stage', launch.nativeStage],
    ['Startup Windows error', launch.win32Error],
    ['Startup data folder evidence', launch.dataFolderEvidence],
  ];
  return facts.flatMap(([label, value]) =>
    value === undefined ? [] : [`${label}: ${value}`],
  );
}

/**
 * Copy diagnostics (CAN-7061): a bounded summary built from status the host
 * already holds, so it works while the service is down. Codes and counts
 * only: no error message, log line, path, id or reservation diagnostic.
 */
export function backgroundServiceDiagnostics(input: {
  readonly status?: BackgroundServiceStatus;
  readonly recovery?: W5RecoveryStatus;
  /** Whether the person is on the computer that runs the service. */
  readonly place: 'this-computer' | 'remote-control';
}): string {
  const { status, recovery } = input;
  const lines = [
    'Background service diagnostics (format 2)',
    `Viewed from: ${input.place}`,
    `Service state: ${status?.state ?? 'unknown'}`,
  ];
  if (status) {
    lines.push(
      `Reason: ${status.reason ?? 'none'}`,
      // CAN-8317: a restart hold shows `start_failed` for a timeout too.
      ...(status.firstReason ? [`First reason: ${status.firstReason}`] : []),
      `Try again: ${status.retry}`,
      `Restart required: ${status.recovery === 'restart_app' ? 'yes' : 'no'}`,
      ...(status.handoff ? [`Startup handoff failure: ${status.handoff}`] : []),
      ...launchLines(status.launch),
      ...(status.backupWarning
        ? [`Startup backup warning: ${status.backupWarning}`]
        : []),
      ...(status.settingsHeld ? ['Settings changes kept: yes'] : []),
      ...(status.operationTrackingLost ? ['Operation tracking lost: yes'] : []),
      ...(status.ownLogin
        ? ["Answers with the computer's own login: yes"]
        : []),
      ...(status.securityTools
        ? [
            `Security software: ${status.securityTools.join(', ')}${
              status.securityToolCertain ? ' (its own verdict)' : ''
            }`,
          ]
        : []),
      ...(status.securityPolicyLikely
        ? ['Security policy evidence: killed before ready (likely)']
        : []),
      `Status sequence: ${status.sequence}`,
    );
  }
  if (recovery && recovery.state !== 'hidden') {
    const counts = new Map<string, number>();
    for (const entry of recovery.entries) {
      const prefix = entry.id.split(':', 1)[0] ?? '';
      const category = RECOVERY_TARGET_CATEGORIES.find(
        (known) => known === prefix,
      );
      const key = category ?? 'other';
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    lines.push(
      `Workspace recovery: ${recovery.state}`,
      `Recovery targets: ${
        counts.size === 0
          ? 'none'
          : [...counts].map(([key, count]) => `${key} ${count}`).join(', ')
      }`,
    );
    // The startup's own result, not the current service cause (plan 7E).
    if (recovery.reason)
      lines.push(
        '',
        'Last startup recovery result',
        `Result: ${recovery.reason}`,
      );
  }
  return lines.join('\n');
}
