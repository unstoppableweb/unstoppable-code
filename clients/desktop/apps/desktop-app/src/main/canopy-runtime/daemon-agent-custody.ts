import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';

export function daemonAnswersForItself(client: {
  readonly runtime?: { readonly agentCustody?: string | undefined };
}): boolean {
  return client.runtime?.agentCustody === 'daemon';
}

export function daemonRunsStepsForItself(
  client: Parameters<typeof daemonAnswersForItself>[0],
): boolean {
  return (
    daemonAnswersForItself(client) || client.runtime?.agentCustody === 'shared'
  );
}

export const SELF_CUSTODY_HELPER_MESSAGE =
  "This isn't available while the background service runs on its own, outside the app. You can still do it by hand.";

const SELF_CUSTODY_HELPER_ERROR = 'DaemonSelfCustodyHelperError';

export class DaemonSelfCustodyHelperError extends CanopyOperationError {
  public constructor() {
    super({
      kind: 'capability_unavailable',
      code: 'worker.agent.helperUnavailable',
      message: SELF_CUSTODY_HELPER_MESSAGE,
      retry: { kind: 'never' },
    });
    this.name = SELF_CUSTODY_HELPER_ERROR;
  }
}

export function isDaemonSelfCustodyHelperError(error: unknown): boolean {
  return error instanceof Error && error.name === SELF_CUSTODY_HELPER_ERROR;
}
