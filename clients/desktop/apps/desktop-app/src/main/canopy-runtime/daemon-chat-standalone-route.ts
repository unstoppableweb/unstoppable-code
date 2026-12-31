import { randomUUID } from 'node:crypto';
import { CanopyClientError, runAgentHostWrite } from '@canopy/core-client';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { selectAgentHostRoute } from '@canopy/desktop-shared/node/agent-host-route/selector';
import type { PersistedChatTab } from '@canopy/desktop-shared/types';
import type {
  CoreChatHistoryArchiveResumedTab,
  CoreChatHistoryArchiveResumeParams,
  CoreChatHistoryArchiveResumeResult,
  CoreChatStandaloneInitParams,
  CoreChatStandaloneInitResult,
} from '@canopy/protocol/canopy-core';
import { isPersistedChatTab } from '../lib/chat-tabs-reader';
import { openDaemonChatSession } from './daemon-chat-session';

export const DAEMON_CHAT_STANDALONE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

export function routesStandaloneChatToDaemon(): boolean {
  let platform: PlatformOperatingSystem;
  try {
    platform = hostPlatformOperatingSystem();
  } catch {
    return false;
  }
  return (
    DAEMON_CHAT_STANDALONE_PLATFORMS[platform] === true &&
    selectAgentHostRoute() === 'daemon'
  );
}

type StandaloneClient = Awaited<ReturnType<typeof openDaemonChatSession>>;

async function sendStandaloneInstruction<Result>(
  operation: string,
  send: (client: StandaloneClient) => Promise<Result>,
): Promise<Result> {
  try {
    return await runAgentHostWrite({
      operation,
      daemon: async (attempt) => {
        const client = await openDaemonChatSession(
          'electron-main:chat-lifecycle',
          ['core.chat.write'],
        );
        attempt.markReached();
        const sent = send(client);
        attempt.markDispatched();
        return await sent;
      },
    });
  } catch (error) {
    if (error instanceof CanopyOutcomeUnknownError) throw error;
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
}

export function initStandaloneChatOnDaemon(
  params: CoreChatStandaloneInitParams,
): Promise<CoreChatStandaloneInitResult> {
  return sendStandaloneInstruction('core.chat.standalone.init', (client) =>
    client.instruction('core.chat.standalone.init', params),
  );
}

export async function resumeStandaloneArchiveOnDaemon(
  params: CoreChatHistoryArchiveResumeParams,
  idempotencyKey: string = randomUUID(),
): Promise<CoreChatHistoryArchiveResumeResult> {
  const send = (): Promise<CoreChatHistoryArchiveResumeResult> =>
    sendStandaloneInstruction('core.chat.history.archive.resume', (client) =>
      client.instruction('core.chat.history.archive.resume', params, {
        metadata: { idempotencyKey },
      }),
    );
  try {
    return await send();
  } catch (error) {
    if (!(error instanceof CanopyOutcomeUnknownError)) throw error;
    return send();
  }
}

function withDisplayStandIns(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withDisplayStandIns);
  if (typeof value !== 'object' || value === null) return value;
  const record: Record<string, unknown> = Object.fromEntries(
    Object.entries(value).map(([key, child]) => [
      key,
      withDisplayStandIns(child),
    ]),
  );
  if (record.type === 'image' && record.path === undefined) record.path = '';
  if (record.type === 'file_references' && Array.isArray(record.references))
    record.references = record.references.map((reference: unknown) =>
      typeof reference === 'object' && reference !== null
        ? { displayPath: '', absolutePath: '', ...reference }
        : reference,
    );
  return record;
}

export function resumedTabForDisplay(
  tab: CoreChatHistoryArchiveResumedTab,
  installed = false,
): PersistedChatTab {
  const display = withDisplayStandIns(tab);
  if (isPersistedChatTab(display)) return display;
  if (installed)
    return {
      id: tab.id,
      title: tab.title,
      createdAt: tab.createdAt,
      messages: [],
    };
  throw new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'core.chat.history.archive.resume.invalidState',
    message: 'The resumed chat could not be loaded.',
    retry: { kind: 'never' },
  });
}
