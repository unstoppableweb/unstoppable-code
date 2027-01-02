import { createHash } from 'node:crypto';
import { isGuestAccount } from '@canopy/desktop-shared/lib/guest-account';
import type { IpcMainInvokeEvent } from 'electron';
import type {
  FeedbackCrashReportAvailability,
  FeedbackDiagnosticsSnapshot,
  FeedbackDiagnosticsEntryContent,
} from '@canopy/protocol/feedback-report';
import {
  IPC_CHANNELS,
  type FeedbackDiagnosticsPrepareRequest,
  type FeedbackPrepareRequest,
  type FeedbackPrepareResponse,
  type FeedbackSubmitRequest,
  type FeedbackSubmitResponse,
} from '@canopy/desktop-shared/types';
import {
  listOwnCrashDumps,
  planCrashDumpBundle,
  prepareFeedbackBundle,
} from '../feedback/feedback-bundle';
import { crashReportUploadsAvailable } from '../local-only/hosted-features';
import { isRemoteBridgeSender } from '../remote-control/host/bridge-window';
import { submitFeedback } from '../feedback/feedback-submit';
import { getCrashReports } from '../crash-reports';
import { registerIpcHandler } from './register';
import {
  readCanopyCloudAccountWithStatus,
  subscribeCanopyCloudAccountChanges,
  type CanopyCloudAccountEntry,
} from '../lib/canopy-cloud-account-store';
import {
  prepareFeedbackDiagnostics,
  readFeedbackDiagnosticsEntry,
  saveFeedbackDiagnostics,
  releaseFeedbackDiagnostics,
  revokeFeedbackDiagnostics,
} from '../feedback/feedback-snapshots';
import { createFeedbackErrorAccountFence } from '../feedback/feedback-error-account-fence';

function recordSentCrashDumps(dumpNames: readonly string[]): Promise<void> {
  return getCrashReports().recordSent(dumpNames);
}

let accountGeneration = 0;
let subscribed = false;
const errorAccounts = createFeedbackErrorAccountFence();
function reportingCredential(
  entry: CanopyCloudAccountEntry | null,
): string | null {
  return entry && !isGuestAccount(entry) ? entry.apiKey : null;
}

interface AccountRead {
  readonly entry: CanopyCloudAccountEntry | null;
  readonly reporting: string | null | undefined;
}

async function readAccount(): Promise<AccountRead> {
  const result = await readCanopyCloudAccountWithStatus().catch(
    (error: unknown) => {
      errorAccounts.observeUnreadable();
      throw error;
    },
  );
  if (result.status !== 'ok') {
    errorAccounts.observeUnreadable();
    return { entry: null, reporting: undefined };
  }
  const reporting = reportingCredential(result.entry);
  errorAccounts.observeRead(reporting);
  return { entry: result.entry, reporting };
}

function ownerOf(
  event: IpcMainInvokeEvent,
  account: AccountRead,
  errorReport: boolean,
): string {
  if (errorReport && !account.reporting) {
    throw new Error('Sign in to report this error.');
  }
  return createHash('sha256')
    .update(
      JSON.stringify([
        event.sender.id,
        accountGeneration,
        account.entry?.apiKey ?? null,
      ]),
    )
    .digest('hex');
}

function refuseRemoteCrashReport(
  event: IpcMainInvokeEvent,
  request: unknown,
): void {
  if (
    typeof request !== 'object' ||
    request === null ||
    !('includeCrashReport' in request) ||
    request.includeCrashReport !== true
  )
    return;
  if (!crashReportUploadsAvailable())
    throw new Error('Crash reports are off in a local-only build.');
  if (isRemoteBridgeSender(event.sender))
    throw new Error('Attach a crash report from the computer that crashed.');
}

async function crashReportAvailability(): Promise<FeedbackCrashReportAvailability | null> {
  if (!crashReportUploadsAvailable()) return null;
  const { selected } = planCrashDumpBundle(await listOwnCrashDumps());
  const latest = selected[0];
  if (!latest) return null;
  return {
    count: selected.length,
    latestAt: latest.modifiedAt.toISOString(),
  };
}

async function ownerFor(event: IpcMainInvokeEvent): Promise<string> {
  return ownerOf(event, await readAccount(), false);
}

async function admit<T extends { error?: unknown; telemetry?: unknown }>(
  received: T,
): Promise<{ request: T; account: AccountRead }> {
  const account = await readAccount();
  return { request: errorAccounts.admit(received, account.reporting), account };
}

export function registerFeedbackHandlers(): void {
  if (!subscribed) {
    subscribed = true;
    subscribeCanopyCloudAccountChanges((entry) => {
      errorAccounts.observe(reportingCredential(entry));
      accountGeneration += 1;
      void revokeFeedbackDiagnostics();
    });
    void readAccount().catch(() => undefined);
  }
  registerIpcHandler<
    [],
    { snapshots: true; version: 1; errorSource: true; crashReports: boolean }
  >(IPC_CHANNELS.feedbackDiagnosticsCapabilities, (event) => ({
    snapshots: true,
    version: 1,
    errorSource: true,
    crashReports:
      crashReportUploadsAvailable() && !isRemoteBridgeSender(event.sender),
  }));
  registerIpcHandler<[], FeedbackCrashReportAvailability | null>(
    IPC_CHANNELS.feedbackCrashReportAvailability,
    (event) =>
      isRemoteBridgeSender(event.sender) ? null : crashReportAvailability(),
  );
  registerIpcHandler<
    [FeedbackDiagnosticsPrepareRequest],
    FeedbackDiagnosticsSnapshot
  >(IPC_CHANNELS.feedbackDiagnosticsPrepare, async (event, received) => {
    refuseRemoteCrashReport(event, received);
    const { request, account } = await admit(received);
    const owner = ownerOf(event, account, false);
    const snapshot = await prepareFeedbackDiagnostics(owner, request);
    if (owner !== (await ownerFor(event))) {
      await releaseFeedbackDiagnostics(owner, snapshot.id);
      throw new Error('Account changed. Prepare diagnostics again.');
    }
    return snapshot;
  });
  registerIpcHandler<[string, string], FeedbackDiagnosticsEntryContent>(
    IPC_CHANNELS.feedbackDiagnosticsRead,
    async (event, id, entry) => {
      const owner = await ownerFor(event);
      const result = await readFeedbackDiagnosticsEntry(owner, id, entry);
      if (owner !== (await ownerFor(event)))
        throw new Error('Account changed. Reopen the report.');
      return result;
    },
  );
  registerIpcHandler<[string], void>(
    IPC_CHANNELS.feedbackDiagnosticsSave,
    async (event, id) => saveFeedbackDiagnostics(await ownerFor(event), id),
  );
  registerIpcHandler<[string], void>(
    IPC_CHANNELS.feedbackDiagnosticsRelease,
    async (event, id) => releaseFeedbackDiagnostics(await ownerFor(event), id),
  );
  registerIpcHandler<[FeedbackSubmitRequest], FeedbackSubmitResponse>(
    IPC_CHANNELS.feedbackReportSubmit,
    async (event, received) => {
      refuseRemoteCrashReport(event, received);
      const { request, account } = await admit(received);
      const owner = ownerOf(event, account, request.error !== undefined);
      return submitFeedback(
        request,
        {
          owner,
          exact: true,
          validateOwner: async () => {
            if (owner !== (await ownerFor(event)))
              throw new Error('Account changed. Reopen the report.');
          },
        },
        recordSentCrashDumps,
      );
    },
  );
  registerIpcHandler<[FeedbackPrepareRequest], FeedbackPrepareResponse>(
    IPC_CHANNELS.feedbackPrepare,
    async (_event, request) => prepareFeedbackBundle(request),
  );
  registerIpcHandler<[FeedbackSubmitRequest], FeedbackSubmitResponse>(
    IPC_CHANNELS.feedbackSubmit,
    async (event, received) => {
      refuseRemoteCrashReport(event, received);
      if (received.error === undefined)
        return submitFeedback(received, undefined, recordSentCrashDumps);
      const { request, account } = await admit(received);
      if (!request.error)
        return submitFeedback(request, undefined, recordSentCrashDumps);
      const owner = ownerOf(event, account, true);
      return submitFeedback(
        request,
        {
          owner,
          validateOwner: async () => {
            if (owner !== (await ownerFor(event)))
              throw new Error('Account changed. Reopen the report.');
          },
        },
        recordSentCrashDumps,
      );
    },
  );
}
