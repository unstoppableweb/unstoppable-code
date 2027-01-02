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

export const DAEMON_BOTS_SHARE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

export function isBotShareServedByDaemon(): boolean {
  if (!CLOUD_ACCOUNT_AUTHORITY_COMPOSITION_SELECTED) return false;
  let platform: PlatformOperatingSystem;
  try {
    platform = hostPlatformOperatingSystem();
  } catch {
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

const INVALID_REQUEST_MESSAGE = 'Invalid Bot share request.';
const INVALID_IMPORT_REQUEST_MESSAGE = 'Invalid shared Bot request.';

const UNAVAILABLE_MESSAGE = 'Bot sharing isn’t available right now. Try again.';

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

function stateIncludes(
  request: BotShareStateParams['request'],
): readonly BotShareInclude[] {
  if ('recordOnly' in request) return [];
  return request.include === undefined ? ALL_INCLUDES : [request.include];
}

function publishIncludes(
  request: BotSharePublishParams['request'],
): readonly BotShareInclude[] {
  return 'retryPublicLink' in request ? [] : [request.include];
}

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
