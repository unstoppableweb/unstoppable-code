import {
  backgroundServiceStartReason,
  securityToolName,
  type BackgroundServiceOwnerRefusal,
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
export const STARTUP_BACKUP_NOTICE_MESSAGE =
  'The background service is available, and workspace saves remain enabled. Some damaged records may still fail to save; the app retries the backup next launch.';
export const STARTUP_BACKUP_NOTICE_DISMISS_LABEL =
  'Dismiss startup backup notice';
export const SETTINGS_HELD_MESSAGE =
  'Settings changes are kept and saved when the background service is ready.';
export const SETTINGS_HELD_NOTICE_TITLE = 'Waiting for the background service';
export const SETTINGS_HELD_NOTICE_MESSAGE = `${SETTINGS_HELD_MESSAGE} No action is needed.`;
export const SETTINGS_HELD_NOTICE_DISMISS_LABEL =
  'Dismiss settings changes notice';
export const OPERATION_TRACKING_LOST_MESSAGE =
  'Scheduled workflows and new runs may not start while the app reconnects.';
export const OPERATION_TRACKING_LOST_NOTICE_TITLE =
  'Restoring operation tracking';
export const OPERATION_TRACKING_LOST_NOTICE_MESSAGE = `${OPERATION_TRACKING_LOST_MESSAGE} It will keep trying automatically.`;
export const OPERATION_TRACKING_LOST_NOTICE_DISMISS_LABEL =
  'Dismiss operation tracking notice';

export const OWNER_REFUSAL_NOTICE_COPY: Readonly<
  Record<BackgroundServiceOwnerRefusal, BackgroundServiceNoticeCopy>
> = {
  another_app: {
    title: 'Another copy of the app is open',
    message:
      "It controls the background service, so some features won't work here. Quit that copy, and this one takes over.",
  },
  not_offered: {
    title: "Couldn't connect fully to the background service",
    message:
      "It was started outside this app, so some features won't work here. Quit the app, wait a minute, then open it again.",
  },
  not_confirmed: {
    title: "Couldn't connect fully to the background service",
    message:
      "Another app may control it, so some features won't work here. Quit any other copy of the app, then restart this one.",
  },
};
export const OWNER_REFUSAL_NOTICE_DISMISS_LABEL =
  'Dismiss background service control notice';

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

function namesOr(tools: readonly BackgroundServiceSecurityTool[]): string {
  const names = tools.map(securityToolName);
  if (names.length <= 1) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} or ${names[names.length - 1]}`;
}

export function securityPolicyNoticeCopy(input: {
  readonly retry: 'idle' | 'running' | 'failed';
  readonly recovery?: 'restart_app';
  readonly restartUnavailable?: boolean;
  readonly elsewhere?: boolean;
  readonly tools?: readonly BackgroundServiceSecurityTool[];
  readonly certain?: boolean;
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
      ? "The paired computer's data folder appears to have been copied or moved from another install, or its records can't be read. Keep that folder and any original or backup copies, and contact support."
      : "The app's data folder appears to have been copied or moved from another install, or its records can't be read. Keep this folder and any original or backup copies, then copy the diagnostics and contact support.",
  };
}

export const backgroundServiceRetryHelps = (
  status: BackgroundServiceStatus,
): boolean => status.reason !== 'data_folder_mismatch';

export function backgroundServiceRepairCommand(cliName: string): string {
  return `${cliName} daemon repair-endpoint`;
}

export function backgroundServiceNoticeCopy(
  retry: 'idle' | 'running' | 'failed',
  recovery?: 'restart_app',
  restartUnavailable = false,
  repairCommand?: string,
  elsewhere = false,
  dataFolderShared = false,
  recordsReadable = true,
): BackgroundServiceNoticeCopy {
  if (dataFolderShared && !elsewhere) {
    const nextStep =
      recovery === 'restart_app'
        ? restartUnavailable
          ? 'quit and reopen the app. Save any unsaved changes first.'
          : recordsReadable
            ? 'restart the app. Workspace records stay read-only until then.'
            : 'restart the app.'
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

export function backgroundServiceUnavailableCopy(
  status: BackgroundServiceStatus,
  options: {
    readonly restartUnavailable?: boolean;
    readonly repairCommand?: string;
    readonly elsewhere?: boolean;
    readonly recordsReadable?: boolean;
  } = {},
): BackgroundServiceNoticeCopy {
  const {
    restartUnavailable = false,
    elsewhere = false,
    recordsReadable = true,
  } = options;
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
    recordsReadable,
  );
}

const EXPLAINED_STARTUP_REASONS: ReadonlySet<string> = new Set([
  'data_folder_mismatch',
  'data_folder_shared',
  'endpoint_repair_required',
  'security_policy_blocked',
]);

export function backgroundServiceStartupFailureMessage(input: {
  readonly appName: string;
  readonly status: BackgroundServiceStatus | undefined;
  readonly recovery: 'restart' | 'retry' | 'none';
  readonly restartUnavailable: boolean;
  readonly repairCommand: string | undefined;
}): string {
  const { appName, status, recovery, restartUnavailable, repairCommand } =
    input;
  const explained =
    status?.reason !== undefined &&
    EXPLAINED_STARTUP_REASONS.has(status.reason);
  if (explained || recovery !== 'restart') {
    const { title, message } = status
      ? backgroundServiceUnavailableCopy(status, {
          restartUnavailable,
          recordsReadable: false,
          ...(repairCommand !== undefined && { repairCommand }),
        })
      : backgroundServiceNoticeCopy('idle');
    return `${title}. ${message}`;
  }
  return restartUnavailable
    ? `Couldn't start ${appName}. Quit and reopen the app to try again. Save any unsaved changes first.`
    : `Couldn't start ${appName}. Restart the app to try again.`;
}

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

function startFailureLines(status: BackgroundServiceStatus): string[] {
  const failed =
    status.state === 'unavailable' &&
    (status.reason === 'start_failed' ||
      status.handoff !== undefined ||
      status.launch !== undefined);
  return failed
    ? [
        `Startup reason: ${backgroundServiceStartReason(status.launch)}`,
        'Startup log: background-service.log',
      ]
    : [];
}

export function backgroundServiceDiagnostics(input: {
  readonly status?: BackgroundServiceStatus;
  readonly recovery?: W5RecoveryStatus;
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
      ...(status.firstReason ? [`First reason: ${status.firstReason}`] : []),
      `Try again: ${status.retry}`,
      `Restart required: ${status.recovery === 'restart_app' ? 'yes' : 'no'}`,
      ...(status.handoff ? [`Startup handoff failure: ${status.handoff}`] : []),
      ...launchLines(status.launch),
      ...startFailureLines(status),
      ...(status.backupWarning
        ? [`Startup backup warning: ${status.backupWarning}`]
        : []),
      ...(status.settingsHeld ? ['Settings changes kept: yes'] : []),
      ...(status.operationTrackingLost ? ['Operation tracking lost: yes'] : []),
      ...(status.ownerRefusal
        ? [`Control of the service: ${status.ownerRefusal}`]
        : []),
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
    if (recovery.reason)
      lines.push(
        '',
        'Last startup recovery result',
        `Result: ${recovery.reason}`,
      );
  }
  return lines.join('\n');
}
