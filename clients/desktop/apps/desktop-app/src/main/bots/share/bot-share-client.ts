/**
 * The cloud calls behind sharing a Bot (CAN-9525), over the shared Bot API
 * from CAN-9524 (`/api/v1/bots/**`). Shapes come from
 * `@canopy/protocol/bots`; transport, sign-in and errors are the cloud
 * client's, as for shared Agents (`main/agents/canopy-server-client.ts`).
 */
import {
  SHARED_BOT_READER_VERSION,
  SHARED_BOT_READER_VERSION_HEADER,
  type PublishSharedBotPublicShareResponse,
  type ReviewedSharedBotVersion,
  type SharedBotDetail,
} from '@canopy/protocol/bots';
import {
  CanopyCloudClientError,
  requestCanopyCloudJson,
  requestCanopyCloudNoContent,
  resolveCanopyCloudCredentialContext,
  withDialogReadBound,
  type CanopyCloudCredentialContext,
} from '../../canopy-cloud/client';
import { getCanopyCloudBaseUrl } from '../../canopy-cloud/config';
import type {
  BotShareClient as CoreBotShareClient,
  PublishedPublicLink,
} from '@canopy/core-runtime/node/bots/share/handlers';

const BOTS_API = '/api/v1/bots';
/**
 * CAN-9947: every reply that carries a Bot document is served at this
 * version; without it, the server serves an image as the default mark.
 */
const READER_HEADERS = {
  [SHARED_BOT_READER_VERSION_HEADER]: String(SHARED_BOT_READER_VERSION),
};

function botPath(sharedBotId: string): string {
  return `${BOTS_API}/${encodeURIComponent(sharedBotId)}`;
}

/**
 * Rule R4: every write tied to a reviewed version goes to the cloud's
 * reviewed route, which requires that version and compares it under the
 * row lock. A server before it has no such route, so it answers 404 and
 * writes nothing; the original routes would ignore the version and write.
 */
function reviewedPath(path: string): string {
  return `${path}/reviewed`;
}

/** The share state machine's cloud calls (core-runtime), on main's client. */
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
      // Never the reviewed revision in its place: only a server that
      // checked the reviewed version under its row lock answers one.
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

/**
 * The signed-in credential, with the account it belongs to, read from one
 * stored account entry; null when signed out or the cloud is off.
 */
export async function resolveBotShareCredential(): Promise<CanopyCloudCredentialContext | null> {
  try {
    return await resolveCanopyCloudCredentialContext();
  } catch (error) {
    if (error instanceof CanopyCloudClientError) return null;
    throw error;
  }
}

/** The cloud's web page for a share path, or null without a cloud. */
export function botShareWebUrl(path: string): string | null {
  try {
    const base = getCanopyCloudBaseUrl().replace(/\/+$/, '');
    return `${base}${path.startsWith('/') ? path : `/${path}`}`;
  } catch {
    return null;
  }
}
