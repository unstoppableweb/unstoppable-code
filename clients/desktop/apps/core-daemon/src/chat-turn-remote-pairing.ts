import type {
  CoreChatTurnLaunchRefusal,
  VoiceBridgeIdentity,
  WorkerAgentTurnScope,
} from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { HOSTED_BOT_STILL_WORKING_REFUSAL } from '@canopy/protocol/remote-control/channels';
import type { ExternalAgentSender } from '@canopy/protocol/remote-control/shell/external-agent-sender';
import type { ChatTurnDeviceStart } from '@canopy/core-runtime/node/chat/storage/chat-turn-launch-attempts';
import type { DaemonHelperHost } from './agent-helper-runs';

export type RemotePairingStatus =
  | 'paired'
  | 'revoked'
  | 'other_run'
  | 'unknown';

export function pairingAdmits(
  status: RemotePairingStatus,
  releasedHere: true | undefined,
): boolean {
  return (
    status === 'paired' || (status === 'other_run' && releasedHere === true)
  );
}

export const DEVICE_BOT_REVOKED =
  "This device no longer has access to this computer, so the Bot didn't get its message.";
export const DEVICE_BOT_UNCONFIRMED =
  "This computer couldn't confirm that the device still has access, so the Bot didn't get the message. Send it again.";
export const AGENT_BOT_REVOKED =
  "This session no longer has access to this computer, so the Bot didn't get its message.";
export const AGENT_BOT_UNCONFIRMED =
  "This computer couldn't confirm that the session still has access, so the Bot didn't get the message. Send it again.";
export const DEVICE_BOT_BUSY = HOSTED_BOT_STILL_WORKING_REFUSAL;

export interface DeviceBotRefusal {
  readonly reason: Extract<
    CoreChatTurnLaunchRefusal,
    'pairing_revoked' | 'harness_unavailable'
  >;
  readonly shown: string;
}

export function deviceBotRefusal(
  status: RemotePairingStatus,
  from: 'device' | 'agent',
): DeviceBotRefusal | undefined {
  if (status === 'paired') return undefined;
  const agent = from === 'agent';
  return status === 'revoked'
    ? {
        reason: 'pairing_revoked',
        shown: agent ? AGENT_BOT_REVOKED : DEVICE_BOT_REVOKED,
      }
    : {
        reason: 'harness_unavailable',
        shown: agent ? AGENT_BOT_UNCONFIRMED : DEVICE_BOT_UNCONFIRMED,
      };
}

export const DEVICE_START_REVOKED =
  "This device no longer has access to this computer, so its message didn't start.";
export const DEVICE_START_UNCONFIRMED =
  "This computer couldn't confirm that the device still has access, so its message didn't start. Connect again, then send it again.";
export const DEVICE_START_PROJECT_REFUSED =
  "This device can't use this project on this computer, so its message didn't start.";
export const DEVICE_START_BUSY =
  'This chat is still working. Send your message when it finishes.';

export interface DeviceStartChecks {
  pairingStatus(bridge: VoiceBridgeIdentity): Promise<RemotePairingStatus>;
  fullWindowPaired?(bridge: VoiceBridgeIdentity): Promise<boolean>;
  deviceProjects?(deviceId: string): Promise<readonly string[] | undefined>;
  outsideAgentRefusal?(
    scope: WorkerAgentTurnScope,
    messageId: string,
    connectionId: string,
    resumed?: true,
  ): Promise<DeviceBotRefusal | undefined>;
}

export const AGENT_START_REVOKED =
  "This session can't use this chat on this computer any more, so its message didn't start.";
export const AGENT_START_UNCONFIRMED =
  "This computer couldn't confirm that the session may use this chat, so its message didn't start. Send it again.";

export const agentStartUnconfirmed = (): DeviceBotRefusal => ({
  reason: 'harness_unavailable',
  shown: AGENT_START_UNCONFIRMED,
});

export async function outsideAgentRefusal(
  checks: Pick<DeviceStartChecks, 'outsideAgentRefusal'> | undefined,
  { projectId, worktreeId }: { projectId: string; worktreeId: string },
  chatId: string,
  messageId: string,
  { connectionId }: Pick<ExternalAgentSender, 'connectionId'>,
  resumed?: true,
): Promise<DeviceBotRefusal | undefined> {
  if (!checks?.outsideAgentRefusal) return agentStartUnconfirmed();
  return checks.outsideAgentRefusal(
    { workspaceId: projectId, worktreeId, chatId },
    messageId,
    connectionId,
    ...(resumed ? [resumed] : []),
  );
}

export async function resumedAgentsRefusal(
  checks: Pick<DeviceStartChecks, 'outsideAgentRefusal'> | undefined,
  scope: { projectId: string; worktreeId: string },
  chatId: string,
  starts: readonly { readonly id: string; readonly connectionId: string }[],
): Promise<DeviceBotRefusal | undefined> {
  for (const { id, connectionId } of starts) {
    const refusal = await outsideAgentRefusal(
      checks,
      scope,
      chatId,
      id,
      { connectionId },
      true,
    );
    if (refusal) return refusal;
  }
  return undefined;
}

export async function deviceProjectStatus(
  checks: Pick<DeviceStartChecks, 'deviceProjects'> | undefined,
  { controllerDeviceId }: Pick<VoiceBridgeIdentity, 'controllerDeviceId'>,
  projectId: string,
): Promise<Extract<RemotePairingStatus, 'paired' | 'revoked' | 'unknown'>> {
  if (isBotProjectId(projectId)) return 'paired';
  try {
    const projects = await checks?.deviceProjects?.(controllerDeviceId);
    return projects && !projects.includes(projectId) ? 'revoked' : 'paired';
  } catch {
    return 'unknown';
  }
}

export async function deviceStartRefusal(
  checks: DeviceStartChecks | undefined,
  start: ChatTurnDeviceStart,
  bridge: VoiceBridgeIdentity,
  projectId: string,
): Promise<DeviceBotRefusal | undefined> {
  const unconfirmed: DeviceBotRefusal = {
    reason: 'harness_unavailable',
    shown: DEVICE_START_UNCONFIRMED,
  };
  if (!checks) return unconfirmed;
  try {
    const projects = await checks.deviceProjects?.(bridge.controllerDeviceId);
    if (projects && !projects.includes(projectId))
      return {
        reason: 'pairing_revoked',
        shown: DEVICE_START_PROJECT_REFUSED,
      };
    if (
      start === 'full_window_plan' &&
      !(await checks.fullWindowPaired?.(bridge))
    )
      return unconfirmed;
    const status = await checks.pairingStatus(bridge);
    if (status === 'paired') return undefined;
    return status === 'revoked'
      ? { reason: 'pairing_revoked', shown: DEVICE_START_REVOKED }
      : unconfirmed;
  } catch {
    return unconfirmed;
  }
}

export async function remotePairingStatus(
  owner: Pick<DaemonHelperHost, 'checkVoicePairing'> | undefined,
  bridge: VoiceBridgeIdentity,
): Promise<RemotePairingStatus> {
  try {
    const answer = await owner?.checkVoicePairing(bridge);
    if (!answer) return 'unknown';
    if (answer.paired) return 'paired';
    return answer.reason ?? 'unknown';
  } catch {
    return 'unknown';
  }
}

export async function remoteDevicePaired(
  owner: Pick<DaemonHelperHost, 'checkVoicePairing'> | undefined,
  bridge: VoiceBridgeIdentity,
): Promise<boolean> {
  try {
    const answer = await owner?.checkVoicePairing(bridge);
    return (
      answer?.paired === true ||
      (answer?.reason === 'other_run' &&
        answer.connectionUnknown === true &&
        answer.devicePaired === true)
    );
  } catch {
    return false;
  }
}

export async function remoteFullWindow(
  owner: Pick<DaemonHelperHost, 'checkVoicePairing'> | undefined,
  bridge: VoiceBridgeIdentity,
): Promise<boolean> {
  try {
    const answer = await owner?.checkVoicePairing(bridge, { fullWindow: true });
    return answer?.paired === true && answer.fullWindow === true;
  } catch {
    return false;
  }
}

export async function checkRemotePairing(
  owner: Pick<DaemonHelperHost, 'checkVoicePairing'> | undefined,
  bridge: VoiceBridgeIdentity,
): Promise<boolean> {
  try {
    return (await owner?.checkVoicePairing(bridge))?.paired === true;
  } catch {
    return false;
  }
}
