import {
  fitTranscript,
  type TranscriptItem,
} from '../../codex-runtime/transcript-budget';
import { basename } from 'node:path';
import type {
  CanopyJsonValue,
  WorkerAgentTurnLaunch,
  WorkerAgentTurnScope,
} from '@canopy/protocol/canopy-core';
import { CODEX_NATIVE_REASONING_ROUTE_FAMILY } from '../../../lib/gateway-model-availability';
import { getObservedCanonicalCodexHome } from '../../codex-runtime/canonical-state';
import type { JsonValue } from '../../codex-runtime/generated/serde_json/JsonValue';
import {
  loadCodexThreadSeedItemsWithLoadCount,
  sanitizeSeedItemsForRouteChange,
} from '../../codex-runtime/rollout-seed';
import {
  filesLeftOutNotice,
  persistedMessagesToCodexSeedItems,
  type FilesLeftOut,
  savedMessageTexts,
  type SavedChatPage,
} from '../../codex-runtime/saved-chat-history';
import type { CodexThreadHandle } from '../../codex-runtime/thread-handle';

export type CodexThreadOrigin =
  | { readonly kind: 'seed'; readonly seedId: string }
  | { readonly kind: 'fork'; readonly throughMessageId: string | null }
  | {
      readonly kind: 'route_change';
      readonly threadId: string;
      readonly targetRouteFamily: string;
      readonly sourceRouteFamily?: string;
    };

export interface CodexThreadHistory {
  readonly guessedThread?: {
    mayReplace(scope: WorkerAgentTurnScope, threadId: string): Promise<boolean>;
    settled(scope: WorkerAgentTurnScope, threadId: string): Promise<void>;
  };
  readSeed(seedId: string): Promise<readonly CanopyJsonValue[]>;
  savedMessages(scope: WorkerAgentTurnScope): Promise<{
    readonly messages: SavedChatPage['messages'];
    readonly neverSent: ReadonlySet<string>;
  }>;
  adoptThread(
    scope: WorkerAgentTurnScope,
    origin: CodexThreadOrigin,
    threadId: string,
    notice: string | null,
  ): Promise<boolean>;
}

export function codexThreadOrigin(
  session: WorkerAgentTurnLaunch['session'],
): CodexThreadOrigin | null {
  if (session.providerSessionId !== null) return null;
  if (session.reconstructionSeedId !== null)
    return { kind: 'seed', seedId: session.reconstructionSeedId };
  return session.fork === null
    ? null
    : { kind: 'fork', throughMessageId: session.fork.resumeAt };
}

const THREAD_RIGHTS =
  /^\s*<(?:permissions instructions|environments_instructions|collaboration_mode|multi_agent_mode|persistent_mode|skills_instructions|plugins_instructions|apps_instructions|catalog_apps_instructions|tools)>/;
const THREAD_ENVIRONMENT = /^\s*<environment_context>/;

function isObject(value: JsonValue): value is { [key in string]?: JsonValue } {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function withoutThreadRights(
  items: readonly TranscriptItem[],
): TranscriptItem[];
function withoutThreadRights(items: readonly JsonValue[]): JsonValue[];
function withoutThreadRights(items: readonly JsonValue[]): JsonValue[] {
  return items.flatMap((item): JsonValue[] => {
    if (!isObject(item)) return [item];
    if (item.type === 'additional_tools') return [];
    if (
      item.type !== 'message' ||
      (item.role !== 'developer' && item.role !== 'user') ||
      !Array.isArray(item.content)
    )
      return [item];
    const own = item.role === 'user' ? THREAD_ENVIRONMENT : THREAD_RIGHTS;
    const content = item.content.filter(
      (part) =>
        !isObject(part) ||
        typeof part.text !== 'string' ||
        !own.test(part.text),
    );
    if (content.length === item.content.length) return [item];
    return content.length > 0 ? [{ ...item, content }] : [];
  });
}

async function seedItems(
  history: CodexThreadHistory,
  seedId: string,
): Promise<JsonValue[] | null> {
  const items = withoutThreadRights(
    sanitizeSeedItemsForRouteChange([...(await history.readSeed(seedId))], {
      targetRouteFamily: CODEX_NATIVE_REASONING_ROUTE_FAMILY,
    }),
  );
  return items.length > 0 ? items : null;
}

const MAX_NAMED_MESSAGES = 3;

function leftOutNotice(messages: SavedChatPage['messages']): string | null {
  const leftOut = messages.flatMap((message): FilesLeftOut[] => {
    const names = (message.attachmentPaths ?? []).map((path) => basename(path));
    return names.length > 0
      ? [
          {
            text: savedMessageTexts(message).join(' '),
            names,
            count: names.length,
          },
        ]
      : [];
  });
  if (leftOut.length <= MAX_NAMED_MESSAGES) return filesLeftOutNotice(leftOut);
  const files = leftOut.reduce((sum, { count }) => sum + count, 0);
  return `${String(files)} files attached to your earlier messages weren't passed on to Codex. Attach them again if Codex needs them.`;
}

const notices = new WeakMap<CodexThreadOrigin, string>();

async function savedTranscript(
  history: CodexThreadHistory,
  scope: WorkerAgentTurnScope,
  messageId: string,
  origin: Extract<CodexThreadOrigin, { kind: 'fork' }>,
): Promise<TranscriptItem[] | null> {
  const { throughMessageId } = origin;
  const { messages, neverSent } = await history.savedMessages(scope);
  if (
    throughMessageId !== null &&
    !messages.some(({ id }) => id === throughMessageId)
  )
    return null;
  const own = messages.findIndex(({ id }) => id === messageId);
  const kept = (own < 0 ? messages : messages.slice(0, own)).filter(
    ({ id, role }) => role !== 'system' && !neverSent.has(id),
  );
  if (kept.length === 0) return [];
  const items = persistedMessagesToCodexSeedItems(kept);
  const notice = leftOutNotice(kept);
  if (notice !== null) notices.set(origin, notice);
  return items.length > 0 ? items : null;
}

async function routeChangeItems(
  history: CodexThreadHistory,
  turn: { readonly scope: WorkerAgentTurnScope; readonly messageId: string },
  origin: Extract<CodexThreadOrigin, { kind: 'route_change' }>,
): Promise<JsonValue[] | null> {
  const { threadId, targetRouteFamily, sourceRouteFamily } = origin;
  const families = {
    targetRouteFamily,
    ...(sourceRouteFamily !== undefined && { sourceRouteFamily }),
  };
  const saved =
    (await savedTranscript(history, turn.scope, turn.messageId, {
      kind: 'fork',
      throughMessageId: null,
    })) ?? [];
  const codexHome = getObservedCanonicalCodexHome();
  const loaded = codexHome
    ? await loadCodexThreadSeedItemsWithLoadCount({
        codexHome,
        threadId,
        fallbackItems: saved,
        ...families,
      })
    : null;
  const kept =
    loaded?.source === 'rollout'
      ? withoutThreadRights(loaded.items)
      : sanitizeSeedItemsForRouteChange(
          fitTranscript(withoutThreadRights(saved)),
          families,
        );
  return kept.length > 0 ? kept : null;
}

export async function loadCodexThreadHistory(
  origin: CodexThreadOrigin,
  turn: { readonly scope: WorkerAgentTurnScope; readonly messageId: string },
  history: CodexThreadHistory,
): Promise<JsonValue[] | null> {
  try {
    switch (origin.kind) {
      case 'seed':
        return await seedItems(history, origin.seedId);
      case 'fork': {
        const items = await savedTranscript(
          history,
          turn.scope,
          turn.messageId,
          origin,
        );
        return items && fitTranscript(items);
      }
      case 'route_change':
        return await routeChangeItems(history, turn, origin);
    }
  } catch {
    return null;
  }
}

export async function adoptCodexThread(
  origin: CodexThreadOrigin,
  scope: WorkerAgentTurnScope,
  handle: Pick<CodexThreadHandle, 'threadId' | 'delete' | 'unsubscribe'>,
  history: CodexThreadHistory,
): Promise<boolean> {
  let adopted: boolean;
  try {
    adopted = await history.adoptThread(
      scope,
      origin,
      handle.threadId,
      notices.get(origin) ?? null,
    );
  } catch (error) {
    await handle.unsubscribe().catch(() => undefined);
    throw error;
  }
  if (!adopted) await handle.delete().catch(() => undefined);
  return adopted;
}
