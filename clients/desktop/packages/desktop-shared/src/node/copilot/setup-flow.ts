import { classifyError } from '@canopy/protocol/app-errors/classification';
import {
  startDeviceFlow,
  pollDeviceFlow,
  type DeviceFlowOptions,
  type DeviceFlowGrant,
} from './device-flow';
import { atCopilotSetupStep } from './setup-step';
import type { CopilotConnectionStatus } from '../../types/copilot-connection';

/** A declined GitHub sign-in: the person's answer, not a defect (CAN-7884). */
export function copilotSignInDeclinedError(): Error {
  return classifyError(
    new Error('GitHub sign-in was declined.'),
    'external.sign_in_declined',
  );
}

/** A GitHub code that ran out before it was entered (CAN-7884). */
export function copilotSignInCodeExpiredError(): Error {
  return classifyError(
    new Error('The GitHub code expired. Connect again.'),
    'external.sign_in_code_expired',
  );
}

/** Trusted setup ingress. No durable write is permitted before the authority's entitlement probe. */
export async function authorizeCopilotSetup(options: {
  flow: DeviceFlowOptions;
  signal: AbortSignal;
  base: CopilotConnectionStatus;
  progress(status: CopilotConnectionStatus): void;
  install(
    progress: (
      phase: 'downloading' | 'verifying' | 'installing',
      percent?: number,
    ) => void,
  ): Promise<unknown>;
  identity(
    access: string,
    signal: AbortSignal,
  ): Promise<{ login: string; id: string }>;
}): Promise<
  DeviceFlowGrant & {
    version: 1;
    clientId: string;
    host: string;
    login: string;
    id: string;
  }
> {
  const { signal, base, flow } = options;
  const progress = (status: CopilotConnectionStatus): void =>
    options.progress(status);
  await atCopilotSetupStep('runtime-install', () =>
    options.install((phase, percent) => progress({ ...base, phase, percent })),
  );
  signal.throwIfAborted();
  const start = await atCopilotSetupStep('github-device-code', () =>
    startDeviceFlow(flow, signal),
  );
  progress({
    ...base,
    installed: true,
    phase: 'authorizing',
    userCode: start.userCode,
    verificationUri: start.verificationUri,
    expiresAt: start.expiresAt,
  });
  const grant = await atCopilotSetupStep('github-approval', async () => {
    let outcome;
    try {
      outcome = await pollDeviceFlow(flow, start, signal);
    } catch (error) {
      if ((flow.now ?? Date.now)() >= Date.parse(start.expiresAt))
        throw copilotSignInCodeExpiredError();
      throw error;
    }
    if (outcome.status === 'declined') throw copilotSignInDeclinedError();
    if (outcome.status === 'expired') throw copilotSignInCodeExpiredError();
    return outcome.grant;
  });
  progress({ ...base, installed: true, phase: 'checking' });
  const identity = await atCopilotSetupStep('github-account', () =>
    options.identity(grant.accessToken, signal),
  );
  signal.throwIfAborted();
  return {
    version: 1,
    clientId: flow.clientId,
    host: 'https://github.com',
    ...identity,
    ...grant,
  };
}
