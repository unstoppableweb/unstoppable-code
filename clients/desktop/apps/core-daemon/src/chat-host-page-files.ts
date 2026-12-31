import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';

type Scope = Parameters<ChatStateV2Repository['page']>[0];
type Page = Awaited<ReturnType<ChatStateV2Repository['page']>>;
type Row = Page['messages'][number];

export type PagePromptFiles = Pick<Row, 'attachmentPaths' | 'blocks'>;

interface PageFiles {
  readonly transcriptRevision: number;
  readonly until: number;
  readonly prompts: ReadonlyMap<string, PagePromptFiles>;
}

const KEPT_CHATS = 4;
const KEPT_MS = 30_000;

const keptByRepository = new WeakMap<object, Map<string, PageFiles>>();

const keyOf = (scope: Scope, chatId: string): string =>
  JSON.stringify([scope.projectId, scope.worktreeId, chatId]);

export function keepPageFiles(
  repository: object,
  scope: Scope,
  chatId: string,
  page: Pick<Page, 'messages' | 'latestHumanMessage' | 'transcriptRevision'>,
): void {
  const { messages, latestHumanMessage, transcriptRevision } = page;
  const prompts = new Map<string, PagePromptFiles>();
  for (const row of latestHumanMessage
    ? [...messages, latestHumanMessage]
    : messages)
    if (row.role === 'user')
      prompts.set(row.id, {
        ...(row.attachmentPaths && { attachmentPaths: row.attachmentPaths }),
        blocks: row.blocks.filter(({ type }) => type === 'file_references'),
      });
  const kept = keptByRepository.get(repository) ?? new Map<string, PageFiles>();
  keptByRepository.set(repository, kept);
  const key = keyOf(scope, chatId);
  kept.delete(key);
  kept.set(key, { transcriptRevision, until: Date.now() + KEPT_MS, prompts });
  for (const oldest of kept.keys()) {
    if (kept.size <= KEPT_CHATS) break;
    kept.delete(oldest);
  }
}

export async function currentPageFiles(
  repository: Pick<ChatStateV2Repository, 'getState'>,
  scope: Scope,
  chatId: string,
  messageIds: ReadonlySet<string>,
): Promise<ReadonlyMap<string, PagePromptFiles> | undefined> {
  const kept = keptByRepository.get(repository);
  const key = keyOf(scope, chatId);
  const files = kept?.get(key);
  if (!files) return undefined;
  if (files.until <= Date.now()) {
    kept?.delete(key);
    return undefined;
  }
  for (const id of messageIds) if (!files.prompts.has(id)) return undefined;
  const { tabsFile } = await repository.getState(
    scope,
    { chatIds: [] },
    { initializeIfMissing: false },
  );
  const tab = tabsFile.tabs.find(({ id }) => id === chatId);
  return tab?.transcript?.transcriptRevision === files.transcriptRevision
    ? files.prompts
    : undefined;
}
