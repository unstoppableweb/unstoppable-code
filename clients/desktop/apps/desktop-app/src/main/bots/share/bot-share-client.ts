import {
  SHARED_BOT_READER_VERSION,
  SHARED_BOT_READER_VERSION_HEADER,
  type PublishSharedBotPublicShareResponse,
  type ReviewedSharedBotVersion,
  type SharedBotDetail,
} from '@canopy/protocol/bots';
import {
  requestCanopyCloudJson,
  requestCanopyCloudNoContent,
  withDialogReadBound,
  type CanopyCloudCredentialContext,
} from '../../canopy-cloud/client';
import type {
  BotShareClient as CoreBotShareClient,
  PublishedPublicLink,
} from '@canopy/core-runtime/node/bots/share/handlers';

const BOTS_API = '/api/v1/bots';
const READER_HEADERS = {
  [SHARED_BOT_READER_VERSION_HEADER]: String(SHARED_BOT_READER_VERSION),
};

function botPath(sharedBotId: string): string {
  return `${BOTS_API}/${encodeURIComponent(sharedBotId)}`;
}

function reviewedPath(path: string): string {
  return `${path}/reviewed`;
}

export type BotShareClient = CoreBotShareClient<CanopyCloudCredentialContext>;

export type { PublishedPublicLink };

export const botShareClient: BotShareClient = {
  get: (sharedBotId, credentialContext) =>
    requestCanopyCloudJson<SharedBotDetail>(botPath(sharedBotId), {
      headers: READER_HEADERS,
      credentialContext,
    }),
  readState: (sharedBotId, credentialContext) =>
    withDialogReadBound((bound) =>
      requestCanopyCloudJson<SharedBotDetail>(botPath(sharedBotId), {
        ...bound,
        headers: READER_HEADERS,
        credentialContext,
      }),
    ),
  create: (body, credentialContext) =>
    requestCanopyCloudJson<SharedBotDetail>(`${BOTS_API}/keyed`, {
      method: 'POST',
      body: JSON.stringify(body),
      headers: READER_HEADERS,
      credentialContext,
    }),
  update: (sharedBotId, body, credentialContext) =>
    requestCanopyCloudJson<SharedBotDetail>(
      reviewedPath(botPath(sharedBotId)),
      {
        method: 'PUT',
        body: JSON.stringify(body),
        headers: READER_HEADERS,
        credentialContext,
      },
    ),
  publishPublic: async (sharedBotId, reviewed, credentialContext) => {
    const body: ReviewedSharedBotVersion = {
      expectedContentHash: reviewed.contentHash,
      expectedUpdatedAt: reviewed.updatedAt,
      expectedPublicShareId: reviewed.publicShareId,
    };
    const response =
      await requestCanopyCloudJson<PublishSharedBotPublicShareResponse>(
        reviewedPath(`${botPath(sharedBotId)}/public-share`),
        { method: 'POST', body: JSON.stringify(body), credentialContext },
      );
    return {
      publicShare: response.publicShare,
      revision: response.botUpdatedAt ?? null,
    };
  },
  remove: (sharedBotId, credentialContext) =>
    requestCanopyCloudNoContent(botPath(sharedBotId), {
      method: 'DELETE',
      credentialContext,
    }),
  fence: (createKey, credentialContext) =>
    requestCanopyCloudNoContent(
      `${BOTS_API}/keyed/${encodeURIComponent(createKey)}`,
      { method: 'DELETE', credentialContext },
    ),
};
