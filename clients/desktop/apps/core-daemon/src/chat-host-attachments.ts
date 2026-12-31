import { createHash } from 'node:crypto';
import { access, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { CanopyOperationError } from '@canopy/core-runtime';
import { isNetworkOrDevicePath } from '@canopy/core-runtime/node/chat/attachment-preview';
import {
  assertFileReferencePaths,
  buildHostAttachmentPrompt,
  validateAttachmentPath,
  PLUGIN_MENTION_KIND,
} from '@canopy/core-runtime/node/chat/host-attachment-prompt';
import type { CanopyInstructionParams } from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { issueSnapshotProviderOf } from '@canopy/protocol/issue-trackers';
import { stableStringify } from '@canopy/protocol/plans';
import {
  leadsOutOfFolder,
  type DaemonChatFileRoots,
} from './chat-host-file-roots';

export type ChatHostAttachments = NonNullable<
  CanopyInstructionParams<'core.chat.message.send'>['hostAttachments']
>;

type ScopeKey = { readonly projectId: string; readonly worktreeId: string };

function refused(
  kind: 'invalid_argument' | 'capability_unavailable' | 'failed_precondition',
  reason: string,
  message: string,
): CanopyOperationError {
  return new CanopyOperationError({
    kind,
    message,
    details: { reason },
    retry: { kind: 'never' },
  });
}

export function hostAttachmentsOf(
  source: ChatHostAttachments | undefined,
): ChatHostAttachments | undefined {
  const files: ChatHostAttachments = {
    ...(source?.fileReferences?.length && {
      fileReferences: source.fileReferences,
    }),
    ...(source?.attachmentPaths?.length && {
      attachmentPaths: source.attachmentPaths,
    }),
    ...(source?.attachmentPromptContexts?.length && {
      attachmentPromptContexts: source.attachmentPromptContexts,
    }),
  };
  return Object.keys(files).length > 0 ? files : undefined;
}

export function hostAttachmentsDigest(
  source: ChatHostAttachments | undefined,
): string | undefined {
  const files = hostAttachmentsOf(source);
  return files
    ? createHash('sha256')
        .update(stableStringify(files) ?? 'null')
        .digest('hex')
    : undefined;
}

export function namedHostFiles(
  source: ChatHostAttachments | undefined,
): ChatHostAttachments | undefined {
  const attachmentPaths = source?.attachmentPaths?.filter((path) =>
    path.trim(),
  );
  return hostAttachmentsOf({
    fileReferences: source?.fileReferences?.filter(
      ({ kind, absolutePath }) =>
        kind === PLUGIN_MENTION_KIND || absolutePath !== '',
    ),
    attachmentPaths,
    attachmentPromptContexts: source?.attachmentPromptContexts?.filter(
      ({ attachmentPath }) => attachmentPaths?.includes(attachmentPath),
    ),
  });
}

export function messageHostAttachments(
  message: Omit<ChatHostAttachments, 'fileReferences'> & {
    readonly blocks: readonly {
      readonly type: string;
      readonly references?: ChatHostAttachments['fileReferences'];
    }[];
  },
): ChatHostAttachments | undefined {
  return hostAttachmentsOf({
    fileReferences: message.blocks.flatMap((block) =>
      block.type === 'file_references' ? (block.references ?? []) : [],
    ),
    attachmentPaths: message.attachmentPaths,
    attachmentPromptContexts: message.attachmentPromptContexts,
  });
}

function comparableContexts(
  contexts: ChatHostAttachments['attachmentPromptContexts'],
): readonly unknown[] | undefined {
  return contexts?.map((context) => {
    const issueProvider = issueSnapshotProviderOf(context.promptKind);
    return issueProvider === null
      ? context
      : { attachmentPath: context.attachmentPath, issueProvider };
  });
}

export function namesOnlyHeldFiles(
  named: ChatHostAttachments,
  held: ChatHostAttachments | undefined,
): boolean {
  const every = (
    wanted: readonly unknown[] = [],
    known: readonly unknown[] = [],
  ): boolean => {
    const entries = new Set(known.map((entry) => stableStringify(entry)));
    return wanted.every((entry) => entries.has(stableStringify(entry)));
  };
  return (
    every(named.fileReferences, held?.fileReferences) &&
    every(named.attachmentPaths, held?.attachmentPaths) &&
    every(
      comparableContexts(named.attachmentPromptContexts),
      comparableContexts(held?.attachmentPromptContexts),
    )
  );
}

interface ResolvedAttachments {
  readonly attachmentPaths: string[];
  readonly attachmentPromptContexts: NonNullable<
    ChatHostAttachments['attachmentPromptContexts']
  >;
  readonly attachmentBaseDir: string;
}

async function resolveAttachments(
  roots: DaemonChatFileRoots,
  scope: ScopeKey,
  { attachmentPaths = [], attachmentPromptContexts = [] }: ChatHostAttachments,
): Promise<ResolvedAttachments | undefined> {
  if (attachmentPaths.length === 0) return undefined;
  try {
    const listed = await roots.resolveAttachmentsRoot?.(scope);
    if (!listed) throw new Error('No attachments folder.');
    let attachmentBaseDir = listed;
    let paths: string[];
    try {
      paths = attachmentPaths.map((path) =>
        validateAttachmentPath(path, listed),
      );
    } catch {
      const real = await realpath(listed);
      attachmentBaseDir = real;
      paths = await Promise.all(
        attachmentPaths.map(async (path) => {
          if (!isAbsolute(path) || isNetworkOrDevicePath(path))
            throw new Error('Not a local path.');
          return validateAttachmentPath(
            join(await realpath(dirname(path)), basename(path)),
            real,
          );
        }),
      );
    }
    if (isBotProjectId(scope.projectId))
      for (const path of paths)
        if (await leadsOutOfFolder(attachmentBaseDir, path))
          throw new Error('The file leads out of the attachments folder.');
    const resolved = new Map(
      attachmentPaths.map((path, index) => [path, paths[index] ?? path]),
    );
    return {
      attachmentBaseDir,
      attachmentPaths: paths,
      attachmentPromptContexts: attachmentPromptContexts.map((context) => ({
        ...context,
        attachmentPath:
          resolved.get(context.attachmentPath) ?? context.attachmentPath,
      })),
    };
  } catch (error) {
    if (
      isBotProjectId(scope.projectId) &&
      error instanceof CanopyOperationError &&
      error.payload.kind === 'unavailable'
    )
      throw error;
    throw refused(
      'invalid_argument',
      'attachment_path_refused',
      "An attached file is outside this task's attachments folder.",
    );
  }
}

export async function hostAttachmentFiles(
  roots: DaemonChatFileRoots,
  scope: ScopeKey,
  files: ChatHostAttachments,
): Promise<
  { readonly baseDir: string; readonly paths: readonly string[] } | undefined
> {
  const resolved = await resolveAttachments(roots, scope, files);
  return (
    resolved && {
      baseDir: resolved.attachmentBaseDir,
      paths: resolved.attachmentPaths,
    }
  );
}

export async function assertHostAttachmentPaths(
  roots: DaemonChatFileRoots | undefined,
  scope: ScopeKey,
  files: ChatHostAttachments,
): Promise<void> {
  if (!roots)
    throw refused(
      'capability_unavailable',
      'unserved',
      'This core cannot take files with a message.',
    );
  try {
    assertFileReferencePaths(files.fileReferences);
  } catch {
    throw refused(
      'invalid_argument',
      'attachment_path_refused',
      'A mentioned file has a name that cannot be sent to the agent.',
    );
  }
  await resolveAttachments(roots, scope, files);
}

async function assertAttachmentsExist({
  attachmentPaths,
}: ResolvedAttachments): Promise<void> {
  await Promise.all(attachmentPaths.map((path) => access(path))).catch(() => {
    throw refused(
      'failed_precondition',
      'attachment_missing',
      'An attached file is no longer available.',
    );
  });
}

export async function assertHostAttachmentsReadable(
  roots: DaemonChatFileRoots | undefined,
  scope: ScopeKey,
  files: ChatHostAttachments,
): Promise<void> {
  await assertHostAttachmentPaths(roots, scope, files);
  const resolved = roots && (await resolveAttachments(roots, scope, files));
  if (resolved) await assertAttachmentsExist(resolved);
}

export function isHostAttachmentRefusal(error: unknown): boolean {
  if (!(error instanceof CanopyOperationError)) return false;
  const reason: unknown = Reflect.get(Object(error.payload.details), 'reason');
  return (
    reason === 'attachment_path_refused' || reason === 'attachment_missing'
  );
}

export async function hostAttachmentPrompt(
  roots: DaemonChatFileRoots,
  scope: ScopeKey,
  message: ChatHostAttachments & { readonly text: string },
  turn: { readonly cwdRootId?: string; readonly requireFiles?: boolean },
): Promise<string> {
  const resolved = await resolveAttachments(roots, scope, message);
  if (turn.requireFiles && resolved) await assertAttachmentsExist(resolved);
  const cwd = turn.cwdRootId
    ? await Promise.resolve(roots.resolveFileRoot(scope, turn.cwdRootId)).catch(
        () => null,
      )
    : null;
  return buildHostAttachmentPrompt({
    text: message.text,
    fileReferences: message.fileReferences,
    ...resolved,
    ...(cwd && { cwd }),
  });
}
