import type { ManagedHostRoute } from '../../host-tool';
import {
  hostTaskChatDeliverableGetResultSchema,
  type HostTaskChatDeliverableGetInput,
  type HostTaskChatDeliverableGetResult,
} from '../../host-wire/task-chat';
import { CLOUD_CHAT_CAPABILITIES } from '@/lib/canopy-client/cloud-capabilities';
import { downloadCloudChatDeliverable } from '@/lib/cloud/cloud-chat-deliverables';
import { type ToolServiceOutcome } from '../../define-tool';
import { toolError } from '../../tool-errors';
import type { ServerAuthorizedToolContext } from '../../types';
import { authorityReadMetadata } from './common';
import { resolveCloudTaskChat } from './task-identities';
import { projectContentMetadata } from '../../host-wire/content';
import {
  contentLengthBytes,
  decodeDeliverableUtf8,
  deliverableFilenameFromHeader,
  deliverableReadError,
  fitDeliverableTextToResult,
  isTextDeliverableMediaType,
  readBoundedDeliverableBytes,
  safeDeliverableMediaType,
} from './deliverable-helpers';

async function run(
  input: HostTaskChatDeliverableGetInput,
  context: ServerAuthorizedToolContext,
): Promise<ToolServiceOutcome<HostTaskChatDeliverableGetResult>> {
  const host = 'linux-managed';
  if (CLOUD_CHAT_CAPABILITIES.chatDeliverables !== true) {
    return {
      ok: false,
      error: toolError('capability_missing', 'Deliverables are not available.'),
    };
  }

  try {
    const task = await resolveCloudTaskChat(context, input);
    if (!task.ok) return task;

    const response = await downloadCloudChatDeliverable({
      userId: context.user.id,
      chatId: task.chat.chatId,
      deliverableId: input.deliverableId,
    });
    const mediaType = safeDeliverableMediaType(
      response.headers.get('content-type'),
    );
    const sizeBytes = contentLengthBytes(
      response.headers.get('content-length'),
    );
    const filename = deliverableFilenameFromHeader(
      response.headers.get('content-disposition'),
    );
    const bounded = await readBoundedDeliverableBytes(response, input.maxBytes);
    const metadata = authorityReadMetadata(new Date());
    const deliverable = {
      deliverableId: input.deliverableId,
      filename,
      mediaType,
      sizeBytes,
    };
    const sizeIndicatesTruncation =
      sizeBytes !== null && sizeBytes > input.maxBytes;
    const wasTruncated = bounded.truncated || sizeIndicatesTruncation;
    if (!isTextDeliverableMediaType(mediaType)) {
      return {
        ok: true,
        output: shapeDeliverableOutput({
          host,
          deliverable,
          content: null,
          binary: true,
          truncated: wasTruncated,
          metadata,
        }),
        text: 'Read deliverable content.',
      };
    }

    const decoded = decodeDeliverableUtf8(
      bounded.bytes,
      input.maxBytes,
      bounded.clippedAtReadBound,
    );
    if (decoded.binary || decoded.content === null) {
      return {
        ok: true,
        output: shapeDeliverableOutput({
          host,
          deliverable,
          content: null,
          binary: true,
          truncated: wasTruncated || decoded.truncated,
          metadata,
        }),
        text: 'Read deliverable content.',
      };
    }

    const outputBase = {
      host,
      deliverable: { host, ...deliverable },
      binary: false,
      ...projectContentMetadata(metadata),
    };
    const fitted = fitDeliverableTextToResult(
      decoded.content,
      outputBase,
      wasTruncated || decoded.truncated,
    );
    return {
      ok: true,
      output: shapeDeliverableOutput({
        host,
        deliverable,
        content: fitted.content,
        binary: false,
        truncated: fitted.truncated,
        metadata,
      }),
      text: 'Read deliverable content.',
    };
  } catch (error) {
    return { ok: false, error: deliverableReadError(error) };
  }
}

function shapeDeliverableOutput(input: {
  host: string;
  deliverable: Omit<HostTaskChatDeliverableGetResult['deliverable'], 'host'>;
  content: string | null;
  binary: boolean;
  truncated: boolean;
  metadata: ReturnType<typeof authorityReadMetadata>;
}): HostTaskChatDeliverableGetResult {
  return hostTaskChatDeliverableGetResultSchema.parse({
    host: input.host,
    deliverable: { host: input.host, ...input.deliverable },
    content: input.content,
    binary: input.binary,
    truncated: input.truncated,
    ...projectContentMetadata(input.metadata),
  });
}

export const managedTaskChatDeliverableGetRoute: ManagedHostRoute<
  HostTaskChatDeliverableGetInput,
  HostTaskChatDeliverableGetResult
> = { managed: run };
