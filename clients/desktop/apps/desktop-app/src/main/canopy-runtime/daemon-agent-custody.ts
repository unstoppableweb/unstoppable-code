import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';

/*
 * A daemon in `daemon` custody (CAN-10760): one a service manager started,
 * which this app may have claimed since. It answers its agent worker's
 * requests with this computer's own Claude login, takes no owner on
 * `worker.agent.hostRequests`, and keeps doing so until it exits.
 */

/** Whether the daemon behind `client` answers for itself, by its handshake. */
export function daemonAnswersForItself(client: {
  readonly runtime?: { readonly agentCustody?: string | undefined };
}): boolean {
  return client.runtime?.agentCustody === 'daemon';
}

/** Matched by name: a jest module graph can hold a second copy of the class. */
export const SELF_CUSTODY_HELPER_MESSAGE =
  "This isn't available while the background service runs on its own, outside the app. You can still do it by hand.";

const SELF_CUSTODY_HELPER_ERROR = 'DaemonSelfCustodyHelperError';

/**
 * A small-model helper needs a route only this app can lease, and a daemon in
 * `daemon` custody asks no app for one. Nothing was sent, so nothing ran.
 */
export class DaemonSelfCustodyHelperError extends CanopyOperationError {
  public constructor() {
    super({
      kind: 'capability_unavailable',
      code: 'worker.agent.helperUnavailable',
      // Shown as is by commit messages, schedules and Split PR.
      message: SELF_CUSTODY_HELPER_MESSAGE,
      retry: { kind: 'never' },
    });
    this.name = SELF_CUSTODY_HELPER_ERROR;
  }
}

export function isDaemonSelfCustodyHelperError(error: unknown): boolean {
  return error instanceof Error && error.name === SELF_CUSTODY_HELPER_ERROR;
}
