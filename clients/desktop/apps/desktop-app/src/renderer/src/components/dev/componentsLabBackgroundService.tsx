import { useEffect, useRef, type JSX, type ReactNode } from 'react';
import {
  projectRemoteW5Recovery,
  type BackgroundServiceStatus,
  type W5RecoveryStatus,
} from '@canopy/protocol/remote-control/shell';
import {
  BackgroundServiceNotice,
  W5RecoveryNotice,
  type W5RecoveryNoticeProps,
} from '@canopy/ui-shared/components';
import {
  STARTUP_BACKUP_NOTICE_DISMISS_LABEL,
  backgroundServiceRepairCommand,
} from '@canopy/ui-shared/lib';
import { SpecimenCell, SpecimenPanel } from './componentsLabParts';

/**
 * The background service notice (CAN-7061) as it renders: inside the
 * blocked-changes banner through `W5RecoveryNotice`'s `service`, the same
 * composition desktop and Portal mount. Handlers only resolve fixtures.
 */

const NEVER = new Promise<never>(() => undefined);
const settle = (): Promise<void> => Promise.resolve();
const restartScheduled = (): Promise<boolean> => Promise.resolve(true);
// Fixture CLI name; hosts pass their branded one.
const REPAIR_COMMAND = backgroundServiceRepairCommand('app-cli');

/**
 * Presses or focuses the named button once on mount, so a busy, refused or
 * focused state shows without a pointer.
 */
function ActOnMount({
  act,
  children,
}: {
  readonly act: NonNullable<Case['act']>;
  readonly children: ReactNode;
}): JSX.Element {
  const ref = useRef<HTMLDivElement>(null);
  const { kind, testId, buttonLabel } = act;
  useEffect(() => {
    const selector = buttonLabel
      ? `[data-testid="${testId}"] button[aria-label="${buttonLabel}"]`
      : `[data-testid="${testId}"]`;
    const target = ref.current?.querySelector<HTMLButtonElement>(selector);
    if (kind === 'press') target?.click();
    else target?.focus({ preventScroll: true });
  }, [kind, testId, buttonLabel]);
  return (
    <div ref={ref} className="w-full">
      {children}
    </div>
  );
}

const outage: BackgroundServiceStatus = {
  state: 'unavailable',
  reason: 'connection_lost',
  retry: 'idle',
  sequence: 4,
};

const backupWarning: BackgroundServiceStatus = {
  state: 'ok',
  backupWarning: 'source-unreadable',
  retry: 'idle',
  sequence: 3,
};

// Reached, settings saves held: an earlier version's service after an update.
const settingsHeld: BackgroundServiceStatus = {
  state: 'ok',
  settingsHeld: true,
  retry: 'idle',
  sequence: 5,
};

// Reached, operation ledger events recovering on their own (CAN-9518).
const trackingLost: BackgroundServiceStatus = {
  state: 'ok',
  operationTrackingLost: true,
  retry: 'idle',
  sequence: 6,
};

// Claimed, and answering with the computer's own Claude login (CAN-10760).
const ownLogin: BackgroundServiceStatus = {
  state: 'ok',
  ownLogin: true,
  retry: 'idle',
  sequence: 7,
};

const degradedHandoff: BackgroundServiceStatus = {
  state: 'unavailable',
  reason: 'start_failed',
  retry: 'idle',
  recovery: 'restart_app',
  handoff: 'writer_held',
  sequence: 2,
};

const endpointRepair: BackgroundServiceStatus = {
  state: 'unavailable',
  reason: 'endpoint_repair_required',
  retry: 'idle',
  sequence: 3,
};

const dataFolderShared: BackgroundServiceStatus = {
  state: 'unavailable',
  reason: 'data_folder_shared',
  retry: 'idle',
  sequence: 4,
};
// Sample text; the desktop host supplies this computer's real folder.
const DATA_FOLDER = 'C:\\Users\\Sample\\.canopy';

// CAN-10339: the handoff's daemon refused a copied or moved data folder.
const dataFolderMismatch: BackgroundServiceStatus = {
  state: 'unavailable',
  reason: 'data_folder_mismatch',
  retry: 'idle',
  handoff: 'data_folder_mismatch',
  launch: {
    stage: 'attach_or_start',
    errorKind: 'failed_precondition',
    refusal: 'data_folder_mismatch',
    exitCode: 71,
    dataFolderEvidence: 'scope_mismatch',
  },
  sequence: 4,
};

const securityPolicyBlocked: BackgroundServiceStatus = {
  state: 'unavailable',
  reason: 'security_policy_blocked',
  retry: 'idle',
  securityTools: ['crowdstrike_falcon'],
  sequence: 5,
};
// Killed before ready with no tool recognized: a likely block, hedged.
const securityPolicyLikely: BackgroundServiceStatus = {
  state: 'unavailable',
  reason: 'security_policy_blocked',
  retry: 'idle',
  securityPolicyLikely: true,
  sequence: 7,
};
// Sample text; the desktop host reads the real details from main.
const IT_DETAILS =
  'Sample: a security policy is blocking its background service\nObserved error: macOS ended it with SIGKILL before it was ready';
const IT_HELP = {
  helpUrl:
    'https://example.com/support/troubleshooting/allow-the-app-on-a-managed-computer',
  onOpenHelp: (): void => undefined,
};

const blocked: W5RecoveryStatus = {
  state: 'blocked',
  canRecover: false,
  reason: 'log-unavailable',
  entries: [
    {
      id: 'journals:interrupted-change',
      operation: 'core.workspace.update',
      detail: 'Interrupted workspace record update',
    },
  ],
};

// Like the desktop host: both handlers, whichever the status calls for.
const local = {
  repairCommand: REPAIR_COMMAND,
  onRetry: settle,
  onRestart: restartScheduled,
};

interface Case {
  readonly label: string;
  readonly props: W5RecoveryNoticeProps;
  readonly narrow?: boolean;
  /** A notice button to press or focus on mount, by test id. */
  readonly act?: {
    readonly kind: 'press' | 'focus';
    readonly testId: string;
    /** A nested notice button selected by its accessible name. */
    readonly buttonLabel?: string;
  };
}

const RETRY = 'background-service-notice-retry';
const RESTART = 'background-service-notice-restart';
const BACKUP_NOTICE = 'startup-backup-notice';

const desktopCases: readonly Case[] = [
  {
    label:
      'Settings changes waiting: service reached, no action needed (after 3 s)',
    props: { service: { ...local, status: settingsHeld } },
  },
  {
    label:
      'Settings changes waiting beside a startup backup warning (after 3 s)',
    props: {
      service: {
        ...local,
        status: { ...settingsHeld, backupWarning: 'source-unreadable' },
      },
    },
  },
  {
    label: 'Outage with settings changes kept: Try again',
    props: { service: { ...local, status: { ...outage, settingsHeld: true } } },
  },
  {
    label: 'Restoring operation tracking: service reached (after 3 s)',
    props: { service: { ...local, status: trackingLost } },
  },
  {
    label:
      'Restoring operation tracking beside settings changes waiting (after 3 s)',
    props: {
      service: { ...local, status: { ...trackingLost, settingsHeld: true } },
    },
  },
  {
    label: 'Outage while restoring operation tracking: one notice, Try again',
    props: {
      service: {
        ...local,
        status: { ...outage, operationTrackingLost: true },
      },
    },
  },
  {
    label: 'Degraded startup with settings changes kept: Restart app',
    props: {
      service: { ...local, status: { ...degradedHandoff, settingsHeld: true } },
    },
  },
  {
    label: "Chats use this computer's Claude login: service started on its own",
    props: { service: { ...local, status: ownLogin } },
  },
  {
    label: 'Startup backup warning alone: service available, saves enabled',
    props: { service: { ...local, status: backupWarning } },
  },
  {
    label: 'Startup backup warning above blocked changes',
    props: {
      status: blocked,
      canRecover: true,
      service: { ...local, status: backupWarning },
    },
  },
  {
    label: 'Startup backup warning dismissed: blocked changes remain',
    props: {
      status: blocked,
      canRecover: true,
      service: { ...local, status: backupWarning },
    },
    act: {
      kind: 'press',
      testId: BACKUP_NOTICE,
      buttonLabel: STARTUP_BACKUP_NOTICE_DISMISS_LABEL,
    },
  },
  {
    label: 'Outage with a backup warning: only the outage notice shows',
    props: {
      service: {
        ...local,
        status: { ...outage, backupWarning: backupWarning.backupWarning },
      },
    },
  },
  {
    label: 'Outage with no blocked changes: the notice alone, Try again',
    props: { service: { ...local, status: outage } },
  },
  {
    label: 'Outage with blocked changes: Try again above the banner',
    props: {
      status: blocked,
      canRecover: true,
      service: { ...local, status: outage },
    },
  },
  {
    label: 'Try again focused',
    props: { service: { ...local, status: outage } },
    act: { kind: 'focus', testId: RETRY },
  },
  {
    label: 'Try again busy: the service reports a retry running',
    props: { service: { ...local, status: { ...outage, retry: 'running' } } },
  },
  {
    label: 'Try again busy: pressed, waiting on the answer',
    props: { service: { ...local, onRetry: () => NEVER, status: outage } },
    act: { kind: 'press', testId: RETRY },
  },
  {
    label: 'Try again failed',
    props: {
      status: blocked,
      canRecover: true,
      service: { ...local, status: { ...outage, retry: 'failed' } },
    },
  },
  {
    label: 'Degraded startup handoff: Restart app, no Try again',
    props: {
      status: blocked,
      canRecover: true,
      service: { ...local, status: degradedHandoff },
    },
  },
  {
    label: 'Degraded startup before Files opens: Restart app alone',
    props: { service: { ...local, status: degradedHandoff } },
  },
  {
    label: 'Restart app busy: pressed, waiting on the restart',
    props: {
      service: {
        ...local,
        onRestart: () => NEVER,
        status: degradedHandoff,
      },
    },
    act: { kind: 'press', testId: RESTART },
  },
  {
    label: 'Restart app refused: quit and reopen guidance',
    props: {
      service: {
        ...local,
        onRestart: () => Promise.resolve(false),
        status: degradedHandoff,
      },
    },
    act: { kind: 'press', testId: RESTART },
  },
  {
    label: 'Endpoint repair: run the repair command, then Try again',
    props: { service: { ...local, status: endpointRepair } },
  },
  {
    label: 'Endpoint repair after a degraded handoff: then Restart app',
    props: {
      service: {
        ...local,
        status: {
          ...endpointRepair,
          recovery: 'restart_app',
          handoff: 'endpoint_repair_required',
        },
      },
    },
  },
  {
    label: 'Endpoint repair still failing after Try again',
    props: {
      service: { ...local, status: { ...endpointRepair, retry: 'failed' } },
    },
  },
  {
    label: 'Data folder shared: names the folder, then Try again',
    props: {
      service: { ...local, dataFolder: DATA_FOLDER, status: dataFolderShared },
    },
  },
  {
    label:
      'Security policy blocks the service: likely tool, Copy details for IT',
    props: {
      service: {
        ...local,
        ...IT_HELP,
        itDetails: IT_DETAILS,
        status: securityPolicyBlocked,
      },
    },
  },
  {
    label:
      'Security policy likely: killed at launch, no tool recognized, Try again first',
    props: {
      service: {
        ...local,
        ...IT_HELP,
        itDetails: IT_DETAILS,
        status: securityPolicyLikely,
      },
    },
  },
  {
    label: "Security policy blocks the service: Santa's own verdict",
    props: {
      service: {
        ...local,
        ...IT_HELP,
        itDetails: IT_DETAILS,
        status: {
          ...securityPolicyBlocked,
          securityTools: ['santa'],
          securityToolCertain: true,
          retry: 'failed',
        },
      },
    },
  },
  {
    label: 'Security policy blocked the startup handoff: then Restart app',
    props: {
      service: {
        ...local,
        ...IT_HELP,
        itDetails: IT_DETAILS,
        status: {
          state: 'unavailable',
          reason: 'security_policy_blocked',
          retry: 'idle',
          recovery: 'restart_app',
          handoff: 'security_policy_blocked',
          sequence: 6,
        },
      },
    },
  },
  {
    label: 'Data folder shared after a degraded handoff: then Restart app',
    props: {
      service: {
        ...local,
        dataFolder: DATA_FOLDER,
        status: {
          ...dataFolderShared,
          recovery: 'restart_app',
          handoff: 'data_folder_shared',
        },
      },
    },
  },
  {
    label: 'Data folder copied or moved: no Restart app or Try again',
    props: { service: { ...local, status: dataFolderMismatch } },
  },
];

// No onRetry: diagnostics use place: 'remote-control', as in the web host.
const remote = { repairCommand: REPAIR_COMMAND };

const remoteControlCases: readonly Case[] = [
  {
    label: "Chats use the paired computer's Claude login",
    props: { service: { ...remote, status: ownLogin } },
  },
  {
    label: 'Settings changes waiting on the paired computer (after 3 s)',
    props: { service: { ...remote, status: settingsHeld } },
  },
  {
    label: 'Outage with settings changes kept on the paired computer',
    props: {
      service: { ...remote, status: { ...outage, settingsHeld: true } },
    },
  },
  {
    label: 'Restoring operation tracking on the paired computer (after 3 s)',
    props: { service: { ...remote, status: trackingLost } },
  },
  {
    label:
      'Restoring operation tracking with settings changes waiting on the paired computer (after 3 s)',
    props: {
      service: { ...remote, status: { ...trackingLost, settingsHeld: true } },
    },
  },
  {
    label: 'Outage while restoring operation tracking on the paired computer',
    props: {
      service: {
        ...remote,
        status: { ...outage, operationTrackingLost: true },
      },
    },
  },
  {
    label: 'Security policy likely on the paired computer: no tool recognized',
    props: {
      service: { ...remote, ...IT_HELP, status: securityPolicyLikely },
    },
  },
  {
    label: "Security policy blocks the paired computer's service",
    props: {
      service: { ...remote, ...IT_HELP, status: securityPolicyBlocked },
    },
  },
  {
    label: 'Startup backup warning alone on the paired computer',
    props: { service: { ...remote, status: backupWarning } },
  },
  {
    label:
      'Startup backup warning above blocked changes on the paired computer',
    props: {
      status: projectRemoteW5Recovery(blocked),
      service: { ...remote, status: backupWarning },
    },
  },
  {
    label: 'Startup backup warning dismissed here: blocked changes remain',
    props: {
      status: projectRemoteW5Recovery(blocked),
      service: { ...remote, status: backupWarning },
    },
    act: {
      kind: 'press',
      testId: BACKUP_NOTICE,
      buttonLabel: STARTUP_BACKUP_NOTICE_DISMISS_LABEL,
    },
  },
  {
    label: 'Outage on the paired computer takes priority over a backup warning',
    props: {
      service: {
        ...remote,
        status: { ...outage, backupWarning: backupWarning.backupWarning },
      },
    },
  },
  {
    label: 'Outage: Copy diagnostics only, Try again on the paired computer',
    props: {
      status: projectRemoteW5Recovery(blocked),
      service: { ...remote, status: outage },
    },
  },
  {
    label: 'Try again failed on the paired computer',
    props: { service: { ...remote, status: { ...outage, retry: 'failed' } } },
  },
  {
    label: 'Degraded startup handoff: restart the app on the paired computer',
    props: {
      status: projectRemoteW5Recovery(blocked),
      service: { ...remote, status: degradedHandoff },
    },
  },
  {
    label: 'Endpoint repair on the paired computer, then Try again there',
    props: { service: { ...remote, status: endpointRepair } },
  },
  {
    label: 'Endpoint repair on the paired computer, then restart there',
    props: {
      service: {
        ...remote,
        status: {
          ...endpointRepair,
          recovery: 'restart_app',
          handoff: 'endpoint_repair_required',
        },
      },
    },
  },
  {
    label:
      'Endpoint repair without a repair command from the host: generic copy',
    props: { service: { status: endpointRepair } },
  },
  {
    label: 'Data folder shared on the paired computer: generic copy',
    props: { service: { ...remote, status: dataFolderShared } },
  },
];

const longTextCases: readonly Case[] = [
  {
    label: 'Narrow startup backup warning above long blocked changes',
    narrow: true,
    props: {
      status: {
        ...blocked,
        entries: [
          {
            id: 'journals:long',
            operation: 'core.workspace.update',
            detail: 'Long diagnostic detail. '.repeat(12),
          },
        ],
      },
      canRecover: true,
      service: { ...local, status: backupWarning },
    },
  },
  {
    label: 'Narrow settings changes waiting (after 3 s)',
    narrow: true,
    props: { service: { ...local, status: settingsHeld } },
  },
  {
    label: 'Narrow restoring operation tracking (after 3 s)',
    narrow: true,
    props: { service: { ...local, status: trackingLost } },
  },
  {
    label: 'Narrow startup backup warning on the paired computer',
    narrow: true,
    props: { service: { ...remote, status: backupWarning } },
  },
  {
    label: 'Long unbroken repair command with six long blocked entries',
    props: {
      status: {
        ...blocked,
        entries: Array.from({ length: 6 }, (_, index) => ({
          id: `journals:long-${index}`,
          operation: 'core.workspace.update',
          detail: 'Long diagnostic detail. '.repeat(12),
        })),
      },
      canRecover: true,
      service: {
        ...local,
        repairCommand: backgroundServiceRepairCommand(
          `app-cli-${'x'.repeat(120)}`,
        ),
        status: endpointRepair,
      },
    },
  },
  {
    label: 'Long repair command on the paired computer after a handoff',
    props: {
      service: {
        repairCommand: backgroundServiceRepairCommand(
          `app-cli-${'long-segment-'.repeat(10)}preview`,
        ),
        status: {
          ...endpointRepair,
          recovery: 'restart_app',
          handoff: 'endpoint_repair_required',
        },
      },
    },
  },
];

function Cases({ cases }: { readonly cases: readonly Case[] }): JSX.Element {
  return (
    <>
      {cases.map(({ label, props, act, narrow }) => (
        <SpecimenCell key={label} label={label} wide>
          <div className={narrow ? 'w-full max-w-80' : 'w-full'}>
            {act ? (
              <ActOnMount act={act}>
                <W5RecoveryNotice {...props} />
              </ActOnMount>
            ) : (
              <W5RecoveryNotice {...props} />
            )}
          </div>
        </SpecimenCell>
      ))}
    </>
  );
}

export function BackgroundServiceSpecimen(): JSX.Element {
  return (
    <div className="flex flex-col gap-6">
      <SpecimenPanel title="This computer: Try again, Restart app and Copy diagnostics">
        <Cases cases={desktopCases} />
      </SpecimenPanel>
      <SpecimenPanel title="Portal: Copy diagnostics and owning-computer guidance, no action">
        <Cases cases={remoteControlCases} />
      </SpecimenPanel>
      <SpecimenPanel title="Long text">
        <Cases cases={longTextCases} />
      </SpecimenPanel>
      <SpecimenPanel title="Hidden: reached, or reconnecting before a restart fails">
        {(['ok', 'reconnecting'] as const).map((state) => (
          <SpecimenCell key={state} label={`${state}: no notice`} wide>
            <div className="w-full">
              <BackgroundServiceNotice
                {...local}
                status={{ state, retry: 'idle', sequence: 1 }}
              />
            </div>
          </SpecimenCell>
        ))}
        <SpecimenCell
          label="reconnecting with settings changes kept: no notice"
          wide
        >
          <div className="w-full">
            <BackgroundServiceNotice
              {...local}
              status={{ ...settingsHeld, state: 'reconnecting' }}
            />
          </div>
        </SpecimenCell>
      </SpecimenPanel>
    </div>
  );
}
