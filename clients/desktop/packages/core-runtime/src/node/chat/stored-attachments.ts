import { createHash } from 'node:crypto';
import { basename, win32 } from 'node:path';
import {
  CoreChatStoredAttachmentSchema,
  CoreChatStoredMentionSchema,
  type CoreChatStoredAttachment,
  type CoreChatStoredMention,
} from '@canopy/protocol/canopy-core';

interface StoredAttachments {
  readonly attachmentPaths?: readonly string[];
}

export function storedAttachmentDigest(path: string): string {
  return createHash('sha256')
    .update(`canopy.chat.attachment.path\0${path}`)
    .digest('hex');
}

export function storedAttachmentsOf(
  message: StoredAttachments,
  folderOf: (path: string) => CoreChatStoredAttachment['folder'] = () =>
    undefined,
): { attachments: CoreChatStoredAttachment[]; skipped?: number } {
  const paths = message.attachmentPaths ?? [];
  const attachments = paths.flatMap((path) => {
    const folder = folderOf(path);
    const named = CoreChatStoredAttachmentSchema.safeParse({
      name: basename(path),
      pathDigest: storedAttachmentDigest(path),
      ...(folder && { folder }),
    });
    return named.success ? [named.data] : [];
  });
  const skipped = paths.length - attachments.length;
  return skipped > 0 ? { attachments, skipped } : { attachments };
}

interface StoredReference {
  readonly displayPath: string;
  readonly absolutePath: string;
  readonly kind?: string;
}

interface StoredMentions {
  readonly blocks: readonly {
    readonly type: string;
    readonly references?: readonly StoredReference[];
  }[];
}

export const PATH_START = /^(?:\/|[A-Za-z]:[\\/]|\\|file:)/;

const PLUGIN_LOCATOR = /^plugin:\/\/([^/]+)\/([^/]+)$/;

function pluginOf({
  kind,
  absolutePath,
}: StoredReference): CoreChatStoredMention['plugin'] {
  const ids = kind === 'plugin' ? PLUGIN_LOCATOR.exec(absolutePath) : null;
  if (!ids) return undefined;
  try {
    return {
      marketplaceId: decodeURIComponent(ids[1]),
      pluginName: decodeURIComponent(ids[2]),
    };
  } catch {
    return undefined;
  }
}

export function storedMentionsOf(
  message: StoredMentions,
): CoreChatStoredMention[] {
  return message.blocks
    .flatMap((block) =>
      block.type === 'file_references' ? (block.references ?? []) : [],
    )
    .flatMap((reference, index) => {
      const { displayPath } = reference;
      const plugin = pluginOf(reference);
      const mention = CoreChatStoredMentionSchema.safeParse({
        index,
        name: PATH_START.test(displayPath)
          ? win32.basename(displayPath)
          : displayPath,
        ...(plugin && { plugin }),
      });
      return mention.success ? [mention.data] : [];
    });
}
