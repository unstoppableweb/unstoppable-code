import {
  ChatHistoryListParamsSchema,
  ChatHistoryListResultSchema,
  ChatArchiveListParamsSchema,
  ChatArchiveListErrorSchema,
  ChatArchiveListResultSchema,
} from './archive-lists';
// Nested core modules use ../../ for common canopy-core definitions.

import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../../definitions';
import {
  defineCanopyQuery,
  defineCanopyQueryRegistry,
  defineCanopyStream,
  defineCanopyStreamRegistry,
} from '../shared';
import {
  CoreChatEventsEndSchema,
  CoreChatEventsErrorSchema,
  CoreChatEventsItemSchema,
  CoreChatEventsOpenResultSchema,
  CoreChatEventsParamsSchema,
} from './events';
import {
  CoreChatListErrorSchema,
  CoreChatListParamsSchema,
  CoreChatListResultSchema,
  CoreChatSnapshotGetErrorSchema,
  CoreChatSnapshotGetParamsSchema,
  CoreChatSnapshotGetResultSchema,
} from './snapshot';
import {
  CoreChatLocateErrorSchema,
  CoreChatLocateParamsSchema,
  CoreChatLocateResultSchema,
} from './locate';
import {
  CoreChatDirectoryListErrorSchema,
  CoreChatDirectoryListParamsSchema,
  CoreChatDirectoryListResultSchema,
} from './directory';
import {
  CoreChatArchiveParamsSchema,
  CoreChatCapabilityStateSchema,
  CoreChatCreateParamsSchema,
  CoreChatDeleteParamsSchema,
  CoreChatForkErrorSchema,
  CoreChatForkParamsSchema,
  CoreChatLifecycleErrorSchema,
  CoreChatLifecycleResultSchema,
  CoreChatUpdateParamsSchema,
} from './commands-lifecycle';
import {
  CoreChatTranscriptPageErrorSchema,
  CoreChatTranscriptPageParamsSchema,
  CoreChatTranscriptPageResultSchema,
  CoreChatTranscriptSearchErrorSchema,
  CoreChatTranscriptSearchParamsSchema,
  CoreChatTranscriptSearchResultSchema,
} from './transcript';
import {
  CoreChatToolOutputReadErrorSchema,
  CoreChatToolOutputReadParamsSchema,
  CoreChatToolOutputReadResultSchema,
} from './tool-output';
import {
  CoreChatContentReadErrorSchema,
  CoreChatContentReadParamsSchema,
  CoreChatContentReadResultSchema,
  CoreChatTranscriptBlocksPageErrorSchema,
  CoreChatTranscriptBlocksPageParamsSchema,
  CoreChatTranscriptBlocksPageResultSchema,
} from './content';
import {
  CoreChatVisualReadErrorSchema,
  CoreChatVisualReadParamsSchema,
  CoreChatVisualReadResultSchema,
} from './visual';
import {
  CoreChatAttachmentPreviewReadErrorSchema,
  CoreChatAttachmentPreviewReadParamsSchema,
  CoreChatAttachmentPreviewReadResultSchema,
} from './attachment-preview';
import {
  CoreChatSendReceiptParamsSchema,
  CoreChatSendReceiptResultSchema,
  CoreChatSendReceiptErrorSchema,
} from './send-receipt';
import {
  CoreChatArchiveGetErrorSchema,
  CoreChatArchiveGetParamsSchema,
  CoreChatArchiveGetResultSchema,
} from './archive-get';
import {
  CoreChatQueueSnapshotGetErrorSchema,
  CoreChatQueueSnapshotGetParamsSchema,
  CoreChatQueueSnapshotGetResultSchema,
} from './queue-snapshot';
import { CORE_CHAT_TRANSFER_QUERY_DEFINITIONS } from './transfer';
import { CORE_CHAT_SCOPE_GRANTS } from './scope';
import { CoreCloudRecordSchema } from '../workspace/reads';
import { z } from 'zod';

/**
 * `core.chat.update`'s result. A `pluginSelections` patch on the web core
 * also answers the capability state it left and whether it staged, with the
 * fields `PUT /cloud/chats/:id/capabilities` answers (CAN-6092).
 */
const CoreChatUpdateResultSchema = CoreChatLifecycleResultSchema.extend({
  capabilities: CoreChatCapabilityStateSchema.extend({
    outcome: z.enum(['staged', 'reverted', 'unchanged']),
  }).optional(),
});

/**
 * `core.chat.fork`'s result. At revision 2 the web core also answers the
 * chat, as `POST /cloud/chats/:id/fork` sends it in `{ chat }` (CAN-6924);
 * the desktop core never sets it.
 */
const CoreChatForkResultSchema = CoreChatLifecycleResultSchema.extend({
  chat: CoreCloudRecordSchema.optional(),
});

/**
 * `core.chat.create`'s result. At revision 2 the web core also answers the
 * chat and, for a create into a sidebar group, the groups, as
 * `POST /cloud/workspaces/:id/chats` sends them (CAN-6924); the desktop core
 * never sets them.
 */
const CoreChatCreateResultSchema = CoreChatLifecycleResultSchema.extend({
  chat: CoreCloudRecordSchema.optional(),
  itemGroups: CoreCloudRecordSchema.optional(),
});

export const CORE_CHAT_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.chat.create': defineCanopyInstruction({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      params: CoreChatCreateParamsSchema,
      result: CoreChatCreateResultSchema,
      error: CoreChatLifecycleErrorSchema,
      idempotency: 'keyed',
      requiredGrants: ['core.chat.write'],
    }),
    'core.chat.update': defineCanopyInstruction({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      params: CoreChatUpdateParamsSchema,
      result: CoreChatUpdateResultSchema,
      error: CoreChatLifecycleErrorSchema,
      idempotency: 'keyed',
      requiredGrants: ['core.chat.write'],
    }),
    'core.chat.archive': defineCanopyInstruction({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      params: CoreChatArchiveParamsSchema,
      result: CoreChatLifecycleResultSchema,
      error: CoreChatLifecycleErrorSchema,
      idempotency: 'keyed',
      requiredGrants: ['core.chat.write'],
    }),
    'core.chat.delete': defineCanopyInstruction({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      params: CoreChatDeleteParamsSchema,
      result: CoreChatLifecycleResultSchema,
      error: CoreChatLifecycleErrorSchema,
      idempotency: 'keyed',
      requiredGrants: ['core.chat.write'],
    }),
    'core.chat.fork': defineCanopyInstruction({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      params: CoreChatForkParamsSchema,
      result: CoreChatForkResultSchema,
      error: CoreChatForkErrorSchema,
      idempotency: 'keyed',
      requiredGrants: ['core.chat.write'],
    }),
  });
export const CORE_CHAT_QUERY_DEFINITIONS = defineCanopyQueryRegistry('core', {
  'core.chat.send.receipt': defineCanopyQuery({
    plane: 'core',
    domain: 'chat',
    version: 1,
    placement: 'core-only',
    idempotency: 'inherent',
    requiredGrants: ['core.chat.read'],
    params: CoreChatSendReceiptParamsSchema,
    result: CoreChatSendReceiptResultSchema,
    error: CoreChatSendReceiptErrorSchema,
  }),
  'core.chat.snapshot.get': defineCanopyQuery({
    plane: 'core',
    domain: 'chat',
    version: 1,
    placement: 'core-only',
    idempotency: 'inherent',
    requiredGrants: ['core.chat.read'],
    params: CoreChatSnapshotGetParamsSchema,
    result: CoreChatSnapshotGetResultSchema,
    error: CoreChatSnapshotGetErrorSchema,
  }),
  'core.chat.list': defineCanopyQuery({
    plane: 'core',
    domain: 'chat',
    version: 1,
    placement: 'core-only',
    idempotency: 'inherent',
    requiredGrants: ['core.chat.read'],
    params: CoreChatListParamsSchema,
    result: CoreChatListResultSchema,
    error: CoreChatListErrorSchema,
  }),
  'core.chat.locate': defineCanopyQuery({
    plane: 'core',
    domain: 'chat',
    version: 1,
    placement: 'core-only',
    idempotency: 'inherent',
    requiredGrants: ['core.chat.read'],
    params: CoreChatLocateParamsSchema,
    result: CoreChatLocateResultSchema,
    error: CoreChatLocateErrorSchema,
  }),
  'core.chat.directory.list': defineCanopyQuery({
    plane: 'core',
    domain: 'chat',
    version: 1,
    placement: 'core-only',
    idempotency: 'inherent',
    requiredGrants: ['core.chat.read'],
    params: CoreChatDirectoryListParamsSchema,
    result: CoreChatDirectoryListResultSchema,
    error: CoreChatDirectoryListErrorSchema,
  }),
  'core.chat.transcript.page': defineCanopyQuery({
    plane: 'core',
    domain: 'chat',
    version: 1,
    placement: 'core-only',
    idempotency: 'inherent',
    requiredGrants: ['core.chat.read'],
    params: CoreChatTranscriptPageParamsSchema,
    result: CoreChatTranscriptPageResultSchema,
    error: CoreChatTranscriptPageErrorSchema,
  }),
  'core.chat.transcript.search': defineCanopyQuery({
    plane: 'core',
    domain: 'chat',
    version: 1,
    placement: 'core-only',
    idempotency: 'inherent',
    requiredGrants: ['core.chat.read'],
    params: CoreChatTranscriptSearchParamsSchema,
    result: CoreChatTranscriptSearchResultSchema,
    error: CoreChatTranscriptSearchErrorSchema,
  }),
  'core.chat.toolOutput.read': defineCanopyQuery({
    plane: 'core',
    domain: 'chat',
    version: 1,
    placement: 'core-only',
    idempotency: 'inherent',
    requiredGrants: ['core.chat.read'],
    params: CoreChatToolOutputReadParamsSchema,
    result: CoreChatToolOutputReadResultSchema,
    error: CoreChatToolOutputReadErrorSchema,
  }),
  'core.chat.content.read': defineCanopyQuery({
    plane: 'core',
    domain: 'chat',
    version: 1,
    placement: 'core-only',
    idempotency: 'inherent',
    requiredGrants: ['core.chat.read'],
    params: CoreChatContentReadParamsSchema,
    result: CoreChatContentReadResultSchema,
    error: CoreChatContentReadErrorSchema,
  }),
  'core.chat.transcript.blocks.page': defineCanopyQuery({
    plane: 'core',
    domain: 'chat',
    version: 1,
    placement: 'core-only',
    idempotency: 'inherent',
    requiredGrants: ['core.chat.read'],
    params: CoreChatTranscriptBlocksPageParamsSchema,
    result: CoreChatTranscriptBlocksPageResultSchema,
    error: CoreChatTranscriptBlocksPageErrorSchema,
  }),
  'core.chat.visual.read': defineCanopyQuery({
    plane: 'core',
    domain: 'chat',
    version: 1,
    placement: 'core-only',
    idempotency: 'inherent',
    requiredGrants: ['core.chat.read'],
    params: CoreChatVisualReadParamsSchema,
    result: CoreChatVisualReadResultSchema,
    error: CoreChatVisualReadErrorSchema,
  }),
  // A paired phone's attachment pictures (PM 262): one file a live chat's
  // message lists, refused unless the record names it.
  'core.chat.attachmentPreview.read': defineCanopyQuery({
    plane: 'core',
    domain: 'chat',
    version: 1,
    placement: 'core-only',
    idempotency: 'inherent',
    requiredGrants: ['core.chat.read'],
    params: CoreChatAttachmentPreviewReadParamsSchema,
    result: CoreChatAttachmentPreviewReadResultSchema,
    error: CoreChatAttachmentPreviewReadErrorSchema,
  }),
  // CAN-9199: the same read's unscreened bytes, served by the daemon chat
  // host to the launching desktop's proven peer only (core.chat.host). The
  // desktop screens them for stored secrets before it answers the public
  // read above, which stays the only name a paired phone reaches.
  'core.chat.attachmentPreview.bytes': defineCanopyQuery({
    plane: 'core',
    domain: 'chat',
    version: 1,
    placement: 'core-only',
    idempotency: 'inherent',
    requiredGrants: ['core.chat.read', CORE_CHAT_SCOPE_GRANTS.host],
    params: CoreChatAttachmentPreviewReadParamsSchema,
    result: CoreChatAttachmentPreviewReadResultSchema,
    error: CoreChatAttachmentPreviewReadErrorSchema,
  }),
  'core.chat.transfer.list':
    CORE_CHAT_TRANSFER_QUERY_DEFINITIONS['core.chat.transfer.list'],
  'core.chat.history.list': defineCanopyQuery({
    plane: 'core',
    domain: 'chat',
    version: 1,
    placement: 'core-only',
    idempotency: 'inherent',
    requiredGrants: ['core.chat.read'],
    params: ChatHistoryListParamsSchema,
    result: ChatHistoryListResultSchema,
    error: ChatArchiveListErrorSchema,
  }),
  'core.chat.archives.list': defineCanopyQuery({
    plane: 'core',
    domain: 'chat',
    version: 1,
    placement: 'core-only',
    idempotency: 'inherent',
    requiredGrants: ['core.chat.read'],
    params: ChatArchiveListParamsSchema,
    result: ChatArchiveListResultSchema,
    error: ChatArchiveListErrorSchema,
  }),
  // CAN-9199 S39: one archived chat of a worktree chat scope.
  'core.chat.archive.get': defineCanopyQuery({
    plane: 'core',
    domain: 'chat',
    version: 1,
    placement: 'core-only',
    idempotency: 'inherent',
    requiredGrants: ['core.chat.read'],
    params: CoreChatArchiveGetParamsSchema,
    result: CoreChatArchiveGetResultSchema,
    error: CoreChatArchiveGetErrorSchema,
  }),
  // CAN-9199 B2-A: the queued messages of one worktree chat scope.
  'core.chat.queue.snapshot.get': defineCanopyQuery({
    plane: 'core',
    domain: 'chat',
    version: 1,
    placement: 'core-only',
    idempotency: 'inherent',
    requiredGrants: ['core.chat.read'],
    params: CoreChatQueueSnapshotGetParamsSchema,
    result: CoreChatQueueSnapshotGetResultSchema,
    error: CoreChatQueueSnapshotGetErrorSchema,
  }),
});

export const CORE_CHAT_STREAM_DEFINITIONS = defineCanopyStreamRegistry('core', {
  'core.chat.events': defineCanopyStream({
    plane: 'core',
    domain: 'chat',
    version: 1,
    placement: 'core-only',
    idempotency: 'inherent',
    requiredGrants: ['core.chat.read'],
    params: CoreChatEventsParamsSchema,
    item: CoreChatEventsItemSchema,
    end: CoreChatEventsEndSchema,
    openResult: CoreChatEventsOpenResultSchema,
    error: CoreChatEventsErrorSchema,
  }),
});
