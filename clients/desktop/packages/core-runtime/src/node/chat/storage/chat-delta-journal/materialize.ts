import { randomUUID } from 'node:crypto';
import { basename, join } from 'node:path';
import type { TranscriptDescriptor } from '@canopy/agent-transcript/transcript-storage';
import type { PersistedChatMessage } from '@canopy/agent-transcript/types';
import type { ChatStorageIndexes } from '../chat-storage-transactions';
import type { ActiveRowAnchor } from '../chat-transcript-live-positions';
import {
  readCompleteTranscriptMessages,
  sealTranscriptLines,
  type ChatTranscriptLog,
  type TranscriptFieldMode,
} from '../chat-transcript-log';
import { chatStagedTranscriptRowCodec } from '../chat-scope-file-codec';
import { confinedFsFor } from '../confined-fs';
import { writeJsonValuesCooperatively } from '../cooperative-json';
import { isErrnoException } from '../../../type-guards';
import {
  ChatDeltaJournalIntegrityError,
  type DeltaJournalPatchEffect,
  type DeltaJournalTranscriptEffect,
} from './format';
import { primaryEffects, type JournalCommit } from './replay';
import { upsertActiveMessages } from './transcript-overlay';

function rewriteRevision(toRevision: number, prior: number): number {
  return Math.max(toRevision, prior + 1);
}

async function ensureTranscript(
  log: ChatTranscriptLog,
  transcriptsRoot: string,
  effect: Exclude<DeltaJournalTranscriptEffect, { kind: 'delete' }>,
): Promise<void> {
  try {
    await confinedFsFor(transcriptsRoot).stat(
      join(transcriptsRoot, `${effect.chatId}.jsonl`),
    );
  } catch (error) {
    const create = effect.kind === 'patch' ? false : effect.create;
    if (!(isErrnoException(error) && error.code === 'ENOENT')) throw error;
    if (!create)
      throw new ChatDeltaJournalIntegrityError(
        `Transcript ${effect.chatId} is missing`,
        { cause: error },
      );
    await log.initialize(effect.chatId);
  }
}

async function replaceWithSuffix(
  log: ChatTranscriptLog,
  chatId: string,
  committed:
    | Iterable<PersistedChatMessage>
    | AsyncIterable<PersistedChatMessage>,
  mutable: readonly PersistedChatMessage[],
  revision: number,
  fields: TranscriptFieldMode = 'legacy',
  capturedAnchors?: ReadonlyMap<string, ActiveRowAnchor>,
): Promise<void> {
  const anchors =
    capturedAnchors ??
    (await log.activeSnapshot(chatId)).anchors ??
    new Map<string, ActiveRowAnchor>();
  const mutableIds = new Set(mutable.map((message) => message.id));
  const suffixAnchors = new Map(
    Array.from(anchors).filter(([id]) => mutableIds.has(id)),
  );
  await log.replace(chatId, committed, revision, fields);
  if (mutable.length)
    await log.writeActive(chatId, mutable, suffixAnchors, fields);
}

async function applyPatch(
  log: ChatTranscriptLog,
  effect: DeltaJournalPatchEffect,
  toRevision: number,
  workDirectory: string,
  fields: TranscriptFieldMode = 'legacy',
  capturedAnchors?: ReadonlyMap<string, ActiveRowAnchor>,
): Promise<void> {
  const tailIds = new Set(effect.tail.map((message) => message.id));
  const dropped = new Set([
    ...effect.removedMessageIds,
    ...Array.from(tailIds),
  ]);
  const replacements = new Map(
    effect.patches.map((message) => [message.id, message]),
  );
  const split = effect.tail.length - effect.activeTailCount;
  const tail = effect.tail;
  let rewriteFields = fields;
  if (fields === 'format4-verify') {
    await log.verifyPrepared(
      effect.chatId,
      [...effect.patches, ...tail.slice(0, split)],
      true,
    );
    rewriteFields = 'format4-committed';
  }
  if (
    fields === 'format4-verify' &&
    effect.patches.length === 0 &&
    effect.removedMessageIds.length === 0 &&
    split > 0 &&
    effect.activeTailCount > 0
  ) {
    const activeIds = new Set(tail.slice(split).map((message) => message.id));
    const suffixAnchors = capturedAnchors
      ? new Map(Array.from(capturedAnchors).filter(([id]) => activeIds.has(id)))
      : undefined;
    if (
      await log.tryAppendPatch(
        effect.chatId,
        tail,
        effect.activeTailCount,
        rewriteRevision(toRevision, effect.priorTranscriptRevision),
        rewriteFields,
        suffixAnchors,
      )
    )
      return;
  }
  const files = confinedFsFor(workDirectory);
  await files.mkdir(workDirectory, { recursive: true });
  const staged = join(workDirectory, `${effect.chatId}.${randomUUID()}.jsonl`);
  const codec = chatStagedTranscriptRowCodec(
    log.sealing,
    effect.chatId,
    basename(staged),
  );
  try {
    const surviving = async function* (): AsyncGenerator<PersistedChatMessage> {
      for await (const row of log.iterate(effect.chatId))
        if (!dropped.has(row.id)) yield replacements.get(row.id) ?? row;
    };
    if (codec)
      await writeJsonValuesCooperatively(
        staged,
        sealTranscriptLines(
          codec,
          (async function* (): AsyncGenerator<string> {
            for await (const row of surviving()) yield JSON.stringify(row);
          })(),
        ),
        {
          pretty: false,
          serializedValues: true,
          separator: '\n',
          trailingSeparator: true,
        },
      );
    else
      await writeJsonValuesCooperatively(staged, surviving(), {
        pretty: false,
        separator: '\n',
        trailingSeparator: true,
      });
    await replaceWithSuffix(
      log,
      effect.chatId,
      (async function* (): AsyncGenerator<PersistedChatMessage> {
        yield* readCompleteTranscriptMessages(staged, codec);
        yield* tail.slice(0, split);
      })(),
      tail.slice(split),
      rewriteRevision(toRevision, effect.priorTranscriptRevision),
      rewriteFields,
      capturedAnchors,
    );
  } finally {
    await files.rm(staged, { force: true });
  }
}

export async function applyTranscriptEffect(
  log: ChatTranscriptLog,
  transcriptsRoot: string,
  effect: DeltaJournalTranscriptEffect,
  toRevision: number,
  workDirectory: string,
  fields: TranscriptFieldMode = 'legacy',
  capturedAnchors?: ReadonlyMap<string, ActiveRowAnchor>,
): Promise<void> {
  if (effect.kind === 'delete') {
    await log.remove(effect.chatId);
    return;
  }
  await ensureTranscript(log, transcriptsRoot, effect);
  switch (effect.kind) {
    case 'append':
      return log.append(
        effect.chatId,
        effect.messages,
        undefined,
        undefined,
        fields,
      );
    case 'active':
      return log.writeActive(effect.chatId, effect.messages, undefined, fields);
    case 'active-replace':
      return log.replaceActive(
        effect.chatId,
        effect.messages,
        undefined,
        fields,
      );
    case 'active-upsert':
      return log.writeActive(
        effect.chatId,
        upsertActiveMessages(
          await log.activeMessages(effect.chatId),
          effect.messages,
        ),
        undefined,
        fields,
      );
    case 'replace': {
      const split = effect.messages.length - effect.activeTailCount;
      const rows = effect.messages;
      return replaceWithSuffix(
        log,
        effect.chatId,
        rows.slice(0, split),
        rows.slice(split),
        rewriteRevision(toRevision, effect.priorTranscriptRevision),
        fields,
        capturedAnchors,
      );
    }
    case 'patch':
      return applyPatch(
        log,
        effect,
        toRevision,
        workDirectory,
        fields,
        capturedAnchors,
      );
  }
}

export async function applyRecordTranscripts(
  log: ChatTranscriptLog,
  transcriptsRoot: string,
  record: JournalCommit,
  workDirectory: string,
  fields: TranscriptFieldMode = 'legacy',
  capturedAnchors?: (
    record: JournalCommit,
    effect: DeltaJournalTranscriptEffect,
    effectIndex: number,
  ) => Promise<ReadonlyMap<string, ActiveRowAnchor> | undefined>,
): Promise<void> {
  const effects = primaryEffects(record);
  for (let effectIndex = 0; effectIndex < effects.length; effectIndex += 1) {
    const effect = effects[effectIndex];
    if (!effect) throw new Error('Missing transcript effect');
    await applyTranscriptEffect(
      log,
      transcriptsRoot,
      effect,
      record.toRevision,
      workDirectory,
      fields,
      await capturedAnchors?.(record, effect, effectIndex),
    );
  }
}

export function withTranscriptDescriptors(
  indexes: ChatStorageIndexes,
  descriptors: ReadonlyMap<string, TranscriptDescriptor>,
  turnCountFromDescriptor: ReadonlySet<string>,
): ChatStorageIndexes {
  if (descriptors.size === 0) return indexes;
  return {
    ...indexes,
    live: {
      ...indexes.live,
      tabs: indexes.live.tabs.map((tab) => {
        const descriptor = descriptors.get(tab.id);
        return descriptor ? { ...tab, transcript: descriptor } : tab;
      }),
    },
    archive: {
      ...indexes.archive,
      archived: indexes.archive.archived.map((entry) => {
        const descriptor = descriptors.get(entry.tab.id);
        if (!descriptor) return entry;
        return {
          ...entry,
          tab: { ...entry.tab, transcript: descriptor },
          ...(turnCountFromDescriptor.has(entry.tab.id) &&
          descriptor.userMessageCount !== undefined
            ? { turnCount: descriptor.userMessageCount }
            : {}),
        };
      }),
    },
  };
}
