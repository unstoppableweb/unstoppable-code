import { z } from 'zod';
import { ISSUE_SNAPSHOT_PROMPT_KIND_SCHEMA } from '../../../issue-trackers';

export const CoreChatHostAttachmentPathSchema = z.string().min(1).max(32_768);

export const CoreChatHostFileReferenceSchema = z.strictObject({
  displayPath: CoreChatHostAttachmentPathSchema,
  absolutePath: CoreChatHostAttachmentPathSchema,
  repoName: z.string().min(1).max(32_768).optional(),
  kind: z.string().min(1).max(32_768).optional(),
  textStart: z.number().int().nonnegative().optional(),
});

export const CoreChatAttachmentPromptKindSchema = z.union([
  z.enum(['in-app-browser-resource', 'linear-ticket']),
  ISSUE_SNAPSHOT_PROMPT_KIND_SCHEMA,
]);

export const CoreChatHostAttachmentPromptContextSchema = z.strictObject({
  attachmentPath: CoreChatHostAttachmentPathSchema,
  promptKind: CoreChatAttachmentPromptKindSchema,
});

const HostAttachmentListMax = 1_000;

export const hostAttachmentFields = {
  fileReferences: z
    .array(CoreChatHostFileReferenceSchema)
    .max(HostAttachmentListMax)
    .optional(),
  attachmentPaths: z
    .array(CoreChatHostAttachmentPathSchema)
    .max(HostAttachmentListMax)
    .optional(),
  attachmentPromptContexts: z
    .array(CoreChatHostAttachmentPromptContextSchema)
    .max(HostAttachmentListMax)
    .optional(),
};

export const CORE_CHAT_HOST_ATTACHMENTS_MAX_LENGTH = 512 * 1024;

export const CoreChatMessageSendHostAttachmentsSchema = z
  .strictObject(hostAttachmentFields)
  .refine(
    (files) => Object.values(files).some((list) => (list?.length ?? 0) > 0),
    { message: 'Host attachments name at least one file.' },
  )
  .refine(
    (files) =>
      JSON.stringify(files).length <= CORE_CHAT_HOST_ATTACHMENTS_MAX_LENGTH,
    { message: 'Host attachments are too long.' },
  );
