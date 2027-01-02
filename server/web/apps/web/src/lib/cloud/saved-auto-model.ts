import { createHash } from 'node:crypto';
import { THINKING_LEVELS } from '@canopy/protocol/thinking';
import {
  CloudInvalidModelError,
  type OwnedChat,
} from '@/lib/cloud/cloud-service';
import { loadCloudModelCatalogForUser } from '@/lib/cloud/model-catalog';
import { prisma } from '@/lib/prisma';
import {
  verifiedWorkOwnerForWorkspace,
  type VerifiedWorkOwner,
} from '@/lib/work-owner/verified-work-owner';

const DIGESTED_PROMPT_CHARACTERS = 8_000;

interface SavedAutoPick {
  readonly modelId: string | undefined;
}

interface SavedAutoTurn {
  readonly clientRequestId: string;
  readonly prompt: string;
  readonly cloudAttachments?: unknown;
  readonly fileReferences?: unknown;
}

function isImage(item: unknown): boolean {
  return (
    typeof item === 'object' &&
    item !== null &&
    'mimeType' in item &&
    typeof item.mimeType === 'string' &&
    item.mimeType.startsWith('image/')
  );
}

function isDigestOfTurn(
  inputDigest: string,
  chat: OwnedChat,
  turn: SavedAutoTurn,
  owner: VerifiedWorkOwner,
): boolean {
  const attachments: readonly unknown[] = Array.isArray(turn.cloudAttachments)
    ? turn.cloudAttachments
    : [];
  const fileReferences = Array.isArray(turn.fileReferences)
    ? turn.fileReferences.length
    : 0;
  const images = attachments.filter(isImage).length;
  const digestWith = (
    thinkingLevel: (typeof THINKING_LEVELS)[number] | undefined,
    fast: boolean,
  ): string => {
    const digested = {
      schemaVersion: 1,
      requestId: turn.clientRequestId,
      surface: 'cloud',
      routingScopeId: `chat:${chat.chatId}`,
      executionLane: 'ai_credits',
      policyOwner:
        owner.kind === 'organization'
          ? { kind: owner.kind, externalId: owner.externalId.toLowerCase() }
          : owner,
      state: {
        prompt: turn.prompt.slice(0, DIGESTED_PROMPT_CHARACTERS),
        attachmentCounts: {
          files: attachments.length + fileReferences,
          images,
          documents: attachments.length - images,
        },
        mode: {
          task: 'execute',
          ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
          fast,
          workspace: 'cloud',
        },
      },
    };
    return createHash('sha256').update(JSON.stringify(digested)).digest('hex');
  };
  return [undefined, ...THINKING_LEVELS].some((thinkingLevel) =>
    [false, true].some(
      (fast) => digestWith(thinkingLevel, fast) === inputDigest,
    ),
  );
}

export async function savedAutoPick(
  chat: OwnedChat,
  turn: SavedAutoTurn,
): Promise<SavedAutoPick | undefined> {
  const decision = await prisma.modelRoutingDecision.findUnique({
    where: {
      userId_requestId: {
        userId: chat.userId,
        requestId: turn.clientRequestId,
      },
    },
    select: {
      status: true,
      inputDigest: true,
      selectedModelId: true,
      fallbackModelId: true,
    },
  });
  if (decision === null) return undefined;
  const workOwner = verifiedWorkOwnerForWorkspace(
    chat.workspaceOwnerOrganization,
  );
  if (!isDigestOfTurn(decision.inputDigest, chat, turn, workOwner))
    return undefined;
  return {
    modelId:
      decision.status === 'IN_FLIGHT'
        ? undefined
        : (decision.selectedModelId ?? decision.fallbackModelId),
  };
}

export async function autoPickModelDefinitionId(
  chat: OwnedChat,
  { modelId }: SavedAutoPick,
): Promise<string | undefined> {
  if (modelId === undefined) return undefined;
  const workOwner = verifiedWorkOwnerForWorkspace(
    chat.workspaceOwnerOrganization,
  );
  const catalog = await loadCloudModelCatalogForUser(chat.userId, {
    owner: workOwner,
    workOwner,
  });
  const saved = catalog.models.find(
    (model) => (model.gatewayId ?? model.id) === modelId,
  );
  if (saved === undefined)
    throw new CloudInvalidModelError(
      'The model picked for this message is no longer available. Send a new message to try again.',
    );
  return saved.id;
}
