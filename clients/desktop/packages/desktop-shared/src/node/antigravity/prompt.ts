import type {
  ContentBlock,
  InitializeResponse,
} from '@agentclientprotocol/sdk/unstable';
import { lstat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import {
  ACP_ATTACHMENT_LIMITS,
  AcpAttachmentTypeError,
  acpAttachmentEncodedBytes,
  isAcpImagePath,
  readAcpAttachments,
  type AcpAttachmentSelection,
} from '../acp/prompt-attachments';

export async function readAntigravityAttachments(
  selection: AcpAttachmentSelection | undefined,
  signal: AbortSignal,
): Promise<ContentBlock[]> {
  const blocks = await readAcpAttachments(selection, signal, {
    providerLabel: 'Antigravity',
    pdf: false,
  });
  return blocks.map((block): ContentBlock => {
    if (block.type === 'resource' && 'text' in block.resource) {
      return {
        type: 'text',
        text: `Attached file ${JSON.stringify(block.resource.uri)}:\n${block.resource.text}`,
      };
    }
    return block;
  });
}

export function assertAntigravityAttachmentCapabilities(
  blocks: readonly ContentBlock[],
  initialization: InitializeResponse,
): void {
  if (
    blocks.some((block) => block.type === 'image') &&
    initialization.agentCapabilities?.promptCapabilities?.image !== true
  )
    throw new Error(
      "Couldn't send images to Antigravity. Remove them or choose another model.",
    );
}

export type AntigravityUnrestoredReason =
  | 'unavailable'
  | 'over-limit'
  | 'images-unsupported'
  | 'unsupported-type';

export interface AntigravityUnrestoredAttachment {
  path: string;
  reason: AntigravityUnrestoredReason;
}

export interface AntigravityHistoricalAttachments {
  blocks: ContentBlock[];
  restored: string[];
  unrestored: AntigravityUnrestoredAttachment[];
}

const PDF_EXTENSION = /\.pdf$/i;

function estimatedEncodedBytes(file: string, bytes: number): number {
  return isAcpImagePath(file) ? Math.ceil((bytes * 4) / 3) : bytes;
}

function latestUse(paths: readonly string[]): string[] {
  const byKey = new Map<string, string>();
  for (const path of paths) {
    const key = resolve(path);
    byKey.delete(key);
    byKey.set(key, path);
  }
  return [...byKey.values()];
}

function containingDirectory(
  directories: readonly string[],
  file: string,
): string | undefined {
  if (!isAbsolute(file)) return undefined;
  return directories.find((directory) => {
    const local = relative(resolve(directory), resolve(file));
    return (
      local.length > 0 &&
      !isAbsolute(local) &&
      local !== '..' &&
      !local.startsWith(`..${sep}`)
    );
  });
}

type EarlierAttachmentOutcome =
  | { block: ContentBlock; size: number }
  | { reason: AntigravityUnrestoredReason };

function refusedBeforeRead(
  file: string,
  bytes: number,
  remaining: number,
  images: boolean,
): AntigravityUnrestoredReason | undefined {
  if (PDF_EXTENSION.test(file)) return 'unsupported-type';
  if (!images && isAcpImagePath(file)) return 'images-unsupported';
  if (
    remaining <= 0 ||
    bytes > ACP_ATTACHMENT_LIMITS.rawBytes ||
    estimatedEncodedBytes(file, bytes) > remaining
  )
    return 'over-limit';
  return undefined;
}

function reasonForReadError(error: unknown): AntigravityUnrestoredReason {
  return error instanceof AcpAttachmentTypeError
    ? 'unsupported-type'
    : 'unavailable';
}

async function readEarlierAttachment(
  file: string,
  remaining: number,
  context: {
    attachmentDirectories: readonly string[];
    images: boolean;
    signal: AbortSignal;
  },
): Promise<EarlierAttachmentOutcome> {
  const baseDir = containingDirectory(context.attachmentDirectories, file);
  if (!baseDir) return { reason: 'unavailable' };
  let bytes: number;
  try {
    bytes = (await lstat(file)).size;
  } catch {
    context.signal.throwIfAborted();
    return { reason: 'unavailable' };
  }
  const refused = refusedBeforeRead(file, bytes, remaining, context.images);
  if (refused) return { reason: refused };
  let block: ContentBlock | undefined;
  try {
    [block] = await readAntigravityAttachments(
      { baseDir, paths: [file] },
      context.signal,
    );
  } catch (error) {
    if (context.signal.aborted) throw error;
    return { reason: reasonForReadError(error) };
  }
  if (!block) return { reason: 'unavailable' };
  if (block.type === 'image' && !context.images)
    return { reason: 'images-unsupported' };
  const size = acpAttachmentEncodedBytes(block);
  return size > remaining ? { reason: 'over-limit' } : { block, size };
}

export async function readAntigravityHistoricalAttachments(options: {
  attachmentDirectories: readonly string[];
  paths: readonly string[];
  current: readonly ContentBlock[];
  initialization: InitializeResponse;
  signal: AbortSignal;
}): Promise<AntigravityHistoricalAttachments> {
  const ordered = latestUse(options.paths);
  const images =
    options.initialization.agentCapabilities?.promptCapabilities?.image ===
    true;
  let count = options.current.length;
  let encoded = options.current.reduce(
    (total, block) => total + acpAttachmentEncodedBytes(block),
    0,
  );
  const restored = new Map<string, ContentBlock>();
  const reasons = new Map<string, AntigravityUnrestoredReason>();
  for (const file of [...ordered].reverse()) {
    options.signal.throwIfAborted();
    const remaining =
      count >= ACP_ATTACHMENT_LIMITS.count
        ? 0
        : ACP_ATTACHMENT_LIMITS.encodedBytes - encoded;
    const outcome = await readEarlierAttachment(file, remaining, {
      attachmentDirectories: options.attachmentDirectories,
      images,
      signal: options.signal,
    });
    if ('reason' in outcome) {
      reasons.set(file, outcome.reason);
      continue;
    }
    encoded += outcome.size;
    count += 1;
    restored.set(file, outcome.block);
  }
  options.signal.throwIfAborted();
  const kept = ordered.filter((file) => restored.has(file));
  return {
    blocks: kept.flatMap((file) => {
      const block = restored.get(file);
      return block ? [block] : [];
    }),
    restored: kept,
    unrestored: ordered.flatMap((file) => {
      const reason = reasons.get(file);
      return reason ? [{ path: file, reason }] : [];
    }),
  };
}

export function antigravityUnrestoredCounts(
  history: AntigravityHistoricalAttachments,
): {
  unavailable: number;
  overLimit: number;
  imagesUnsupported: number;
  unsupportedType: number;
  restored: number;
} {
  const count = (reason: AntigravityUnrestoredReason): number =>
    history.unrestored.filter((entry) => entry.reason === reason).length;
  return {
    unavailable: count('unavailable'),
    overLimit: count('over-limit'),
    imagesUnsupported: count('images-unsupported'),
    unsupportedType: count('unsupported-type'),
    restored: history.restored.length,
  };
}

function unrestoredSentences(
  history: AntigravityHistoricalAttachments,
): string[] {
  const counts = antigravityUnrestoredCounts(history);
  const one = (count: number): boolean => count === 1;
  return [
    ...(counts.unavailable > 0
      ? [
          one(counts.unavailable)
            ? "1 earlier attachment couldn't be restored; attach it again if Google needs it."
            : `${counts.unavailable} earlier attachments couldn't be restored; attach them again if Google needs them.`,
        ]
      : []),
    ...(counts.overLimit > 0
      ? [
          one(counts.overLimit)
            ? "1 earlier attachment didn't fit in this message's attachment limit."
            : `${counts.overLimit} earlier attachments didn't fit in this message's attachment limit.`,
        ]
      : []),
    ...(counts.imagesUnsupported > 0
      ? [
          one(counts.imagesUnsupported)
            ? "1 earlier image wasn't sent because this Google runtime doesn't accept images."
            : `${counts.imagesUnsupported} earlier images weren't sent because this Google runtime doesn't accept images.`,
        ]
      : []),
    ...(counts.unsupportedType > 0
      ? [
          one(counts.unsupportedType)
            ? "1 earlier attachment can't be sent to Google because of its file type."
            : `${counts.unsupportedType} earlier attachments can't be sent to Google because of their file type.`,
        ]
      : []),
  ];
}

const UNRESTORED_REASON_TEXT: Readonly<
  Record<AntigravityUnrestoredReason, string>
> = {
  unavailable: 'missing, changed or unreadable',
  'over-limit': 'over the attachment limit',
  'images-unsupported': 'image not accepted by this runtime',
  'unsupported-type': 'file type not supported',
};

export function antigravityHistoryNotice(
  recovered: boolean,
  history: AntigravityHistoricalAttachments | undefined,
): string | undefined {
  const sentences = history ? unrestoredSentences(history) : [];
  if (!recovered) return sentences.length > 0 ? sentences.join(' ') : undefined;
  const intro =
    "Google's saved conversation is unavailable. Continuing with this chat's saved messages";
  if (sentences.length > 0) return `${intro}. ${sentences.join(' ')}`;
  return history && history.restored.length > 0
    ? `${intro} and attachments.`
    : `${intro}.`;
}

export function antigravityPromptContent(input: {
  history: string;
  restored: AntigravityHistoricalAttachments | undefined;
  message: string;
  attachments: readonly ContentBlock[];
  guide: (text: string) => string;
}): ContentBlock[] {
  const { restored } = input;
  const notes = restored
    ? [
        ...(restored.restored.length > 0
          ? [
              `Earlier attachments restored after this text, in transcript order: ${JSON.stringify(restored.restored)}.`,
            ]
          : []),
        ...(restored.unrestored.length > 0
          ? [
              `Earlier attachments that could not be restored: ${JSON.stringify(
                restored.unrestored.map((entry) => ({
                  path: entry.path,
                  reason: UNRESTORED_REASON_TEXT[entry.reason],
                })),
              )}.`,
            ]
          : []),
      ]
    : [];
  const context = [input.history, ...notes].filter(Boolean).join('\n\n');
  if (restored && restored.blocks.length > 0)
    return [
      { type: 'text', text: input.guide(context) },
      ...restored.blocks,
      { type: 'text', text: `The new message:\n\n${input.message}` },
      ...input.attachments,
    ];
  return [
    {
      type: 'text',
      text: input.guide(
        context ? `${context}\n\n${input.message}` : input.message,
      ),
    },
    ...input.attachments,
  ];
}
