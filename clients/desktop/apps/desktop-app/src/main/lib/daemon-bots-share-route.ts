/**
 * CAN-9910: Bot sharing (CAN-9525) on core-daemon. The daemon is the share
 * record's one writer: the Share dialog's read, Share and Publish update,
 * Stop sharing, and a delete's or an archive's stop all run in the daemon's
 * per-Bot share queue. Electron main has no share handlers of its own, and
 * nothing falls back in process: where the daemon doesn't serve sharing
 * (`isBotShareServedByDaemon`) or can't be reached, the call is refused.
 *
 * - The sender is admitted here first, as main's in-process handlers admit
 *   it: only the live main frame of this computer's own app window.
 * - Main builds the copy Share would send (it reads main's Automations) for
 *   each include choice the call may need, read only, and passes it in.
 *   The daemon checks it again, hashes and screens it, and sends it under
 *   its own Cloud-account authority (CAN-6997); no credential leaves the
 *   daemon.
 * - A refusal comes back with the daemon's words, as the in-process
 *   handlers rejected with theirs.
 */
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import { CLOUD_ACCOUNT_AUTHORITY_COMPOSITION_SELECTED } from '@canopy/core-runtime/node/cloud-account/activation';
import {
  BotShareImportParamsSchema,
  BotShareInspectImportParamsSchema,
  BotSharePublishParamsSchema,
  BotShareStateParamsSchema,
  BotShareStopParamsSchema,
  type BotShareBuild,
  type BotSharePublishParams,
  type BotShareStateParams,
} from '@canopy/protocol/canopy-core';
import type {
  BotShareImportResponse,
  BotShareInclude,
  BotShareInspectImportResponse,
  BotSharePublishResponse,
  BotShareRecordState,
  BotShareState,
  BotShareStopResponse,
} from '@canopy/protocol/bots/share-desktop';
import type { BotId } from '@canopy/protocol/chat-targets';
import type { BotHomeUnavailableError as BotHomeUnavailableErrorClass } from '../bots/bot-home';
import type { ElectronDaemonOwnerClient } from '../canopy-runtime/electron-daemon-owner';

/**
 * Which hosts share Bots through core-daemon. Every OS: the daemon's
 * Cloud-account authority and Bot settings store are the same on macOS,
 * Linux and Windows. The daemon composes sharing only with that authority
 * (`CLOUD_ACCOUNT_AUTHORITY_COMPOSITION_SELECTED`, CAN-6997).
 */
export const DAEMON_BOTS_SHARE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

/**
 * Whether core-daemon serves Bot sharing here. Where it doesn't (an E2E
 * build without `CANOPY_E2E_DAEMON_CLOUD_ACCOUNT=1`, or a platform turned
 * off above), every share call is refused.
 */
export function isBotShareServedByDaemon(): boolean {
  if (!CLOUD_ACCOUNT_AUTHORITY_COMPOSITION_SELECTED) return false;
  let platform: PlatformOperatingSystem;
  try {
    platform = hostPlatformOperatingSystem();
  } catch {
    // An unknown host still has one writer: the daemon, as selected.
    return true;
  }
  return DAEMON_BOTS_SHARE_PLATFORMS[platform] === true;
}

const ALL_INCLUDES: readonly BotShareInclude[] = [
  { plugins: true, routines: true },
  { plugins: true, routines: false },
  { plugins: false, routines: true },
  { plugins: false, routines: false },
];

/** The share handlers' own refusal of a request that isn't one. */
const INVALID_REQUEST_MESSAGE = 'Invalid Bot share request.';
const INVALID_IMPORT_REQUEST_MESSAGE = 'Invalid shared Bot request.';

/** The daemon route's own refusal while sharing isn't served. */
const UNAVAILABLE_MESSAGE = 'Bot sharing isn’t available right now. Try again.';

/** The daemon rebuilds a Bot guard refusal from its reason (rule N). */
function guardRefusal(
  error: unknown,
  BotHomeUnavailableError: typeof BotHomeUnavailableErrorClass,
): 'experiment_off' | 'unknown_bot' | 'archived' | 'not_contained' | null {
  if (!(error instanceof BotHomeUnavailableError)) return null;
  switch (error.reason) {
    case 'experiment_off':
    case 'unknown_bot':
    case 'archived':
    case 'not_contained':
      return error.reason;
  }
}

/** The copies main built, in the wire's shape. */
async function buildsFor(
  botId: BotId,
  includes: readonly BotShareInclude[],
): Promise<BotShareBuild[]> {
  if (includes.length === 0) return [];
  const [
    { buildMainSharedBotDocuments },
    documentModule,
    { BotHomeUnavailableError },
  ] = await Promise.all([
    import('../bots/share/main-bot-share'),
    import('../bots/share/build-shared-bot-document'),
    import('../bots/bot-home'),
  ]);
  const results = await buildMainSharedBotDocuments(botId, includes);
  return results.map(({ include, built }): BotShareBuild => {
    if (built.status === 'fulfilled')
      return {
        include,
        built: {
          ok: true,
          document: built.value.document,
          excluded: [...built.value.excluded],
        },
      };
    const error: unknown = built.reason;
    const message =
      error instanceof Error && error.message.length > 0
        ? error.message
        : 'Something went wrong. Try again.';
    const refusal =
      error instanceof documentModule.BotShareNotAllowedError
        ? 'not_allowed'
        : error instanceof documentModule.BotShareSettingsUnreadableError
          ? 'settings_unreadable'
          : (guardRefusal(error, BotHomeUnavailableError) ?? 'failed');
    return { include, built: { ok: false, refusal, message } };
  });
}

/**
 * The include choices a state read can reach: the one asked for, or every
 * choice (the record's, then the cloud copy's, decide). None for the
 * record-only read.
 */
function stateIncludes(
  request: BotShareStateParams['request'],
): readonly BotShareInclude[] {
  if ('recordOnly' in request) return [];
  return request.include === undefined ? ALL_INCLUDES : [request.include];
}

/** Share and Publish update build the choice they send; a link retry none. */
function publishIncludes(
  request: BotSharePublishParams['request'],
): readonly BotShareInclude[] {
  return 'retryPublicLink' in request ? [] : [request.include];
}

/** The daemon's refusal in its own words, as the IPC rejection. */
function asRejection(error: unknown): Error {
  if (error instanceof CanopyOperationError)
    return new Error(error.payload.message);
  return error instanceof Error ? error : new Error(String(error));
}

async function call<Result>(
  operation:
    | 'core.bots.share.state'
    | 'core.bots.share.publish'
    | 'core.bots.share.stop'
    | 'core.bots.share.deletion'
    | 'core.bots.share.inspectImport'
    | 'core.bots.share.import',
  invoke: (client: ElectronDaemonOwnerClient) => Promise<Result>,
): Promise<Result> {
  if (!isBotShareServedByDaemon()) throw new Error(UNAVAILABLE_MESSAGE);
  const { runBotShareCallInDaemon } = await import('./daemon-bots-route');
  try {
    return await runBotShareCallInDaemon(operation, invoke);
  } catch (error) {
    throw asRejection(error);
  }
}

/**
 * `bots:share:get-state`: the full read or the record-only read. Main
 * checks the request against the protocol's schema before it builds or
 * sends anything, with the share handlers' own refusal.
 */
export async function getBotShareStateInDaemon(
  request: unknown,
): Promise<BotShareState | BotShareRecordState> {
  const parsed = BotShareStateParamsSchema.shape.request.safeParse(request);
  if (!parsed.success) throw new Error(INVALID_REQUEST_MESSAGE);
  const builds = await buildsFor(parsed.data.botId, stateIncludes(parsed.data));
  return call('core.bots.share.state', (client) =>
    client.instruction(
      'core.bots.share.state',
      { request: parsed.data, builds },
      { signal: client.signal },
    ),
  );
}

/** `bots:share:publish`: Share, Publish update, or the link retry. */
export async function publishBotShareInDaemon(
  request: unknown,
): Promise<BotSharePublishResponse> {
  const parsed = BotSharePublishParamsSchema.shape.request.safeParse(request);
  if (!parsed.success) throw new Error(INVALID_REQUEST_MESSAGE);
  const builds = await buildsFor(
    parsed.data.botId,
    publishIncludes(parsed.data),
  );
  return call('core.bots.share.publish', (client) =>
    client.instruction(
      'core.bots.share.publish',
      { request: parsed.data, builds },
      { signal: client.signal },
    ),
  );
}

/** `bots:share:stop`: Stop sharing, or Forget. */
export async function stopBotShareInDaemon(
  request: unknown,
): Promise<BotShareStopResponse> {
  const parsed = BotShareStopParamsSchema.shape.request.safeParse(request);
  if (!parsed.success) throw new Error(INVALID_REQUEST_MESSAGE);
  return call('core.bots.share.stop', (client) =>
    client.instruction(
      'core.bots.share.stop',
      { request: parsed.data },
      { signal: client.signal },
    ),
  );
}

/**
 * `bots:share:inspect-import` (CAN-9527 / CAN-9910): reviews a shared Bot
 * for the install modal through `core-daemon` (`core.bots.share.inspectImport`).
 */
export async function inspectSharedBotImportInDaemon(
  request: unknown,
): Promise<BotShareInspectImportResponse> {
  const parsed =
    BotShareInspectImportParamsSchema.shape.request.safeParse(request);
  if (!parsed.success) throw new Error(INVALID_IMPORT_REQUEST_MESSAGE);
  return call('core.bots.share.inspectImport', (client) =>
    client.query(
      'core.bots.share.inspectImport',
      { request: parsed.data },
      { signal: client.signal },
    ),
  );
}

/**
 * `bots:share:import` (CAN-9527 / CAN-9910): adds a copy of a shared Bot
 * through `core-daemon` (`core.bots.share.import`).
 */
export async function importSharedBotInDaemon(
  request: unknown,
): Promise<BotShareImportResponse> {
  const parsed = BotShareImportParamsSchema.shape.request.safeParse(request);
  if (!parsed.success) throw new Error(INVALID_IMPORT_REQUEST_MESSAGE);
  return call('core.bots.share.import', (client) =>
    client.instruction(
      'core.bots.share.import',
      { request: parsed.data },
      { signal: client.signal },
    ),
  );
}

/** CAN-9594: whether the person accepted an unreadable record (once). */
export async function takeBotShareDeleteAcceptanceInDaemon(
  botId: BotId,
): Promise<boolean> {
  const result = await call('core.bots.share.deletion', (client) =>
    client.instruction(
      'core.bots.share.deletion',
      { call: 'takeDeleteAcceptance', botId },
      { signal: client.signal },
    ),
  );
  if (result.call !== 'takeDeleteAcceptance')
    throw new Error('Unexpected Bot share answer.');
  return result.accepted;
}

/**
 * CAN-9594: a delete's stop of the share the record holds, in the daemon's
 * queue. Never rejects: a stop that fails is a failed one.
 */
export async function stopBotShareForDeleteInDaemon(
  botId: BotId,
  acceptUnreadable: boolean,
): Promise<BotShareStopResponse> {
  try {
    const result = await call('core.bots.share.deletion', (client) =>
      client.instruction(
        'core.bots.share.deletion',
        { call: 'stopForDelete', botId, acceptUnreadable },
        { signal: client.signal },
      ),
    );
    if (result.call !== 'stopForDelete')
      throw new Error('Unexpected Bot share answer.');
    return result.stopped;
  } catch (error) {
    return {
      ok: false,
      reason: 'failed',
      message:
        error instanceof Error && error.message.length > 0
          ? error.message
          : 'Something went wrong. Try again.',
    };
  }
}
