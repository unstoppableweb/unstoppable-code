/**
 * The cloud calls behind sharing a Bot (CAN-9525), over the shared Bot API
 * from CAN-9524 (`/api/v1/bots/**`). Shapes come from
 * `@canopy/protocol/bots`; transport, sign-in and errors are the cloud
 * client's, as for shared Agents (`main/agents/canopy-server-client.ts`).
 */
import type {
  KeyedCreateSharedBotBody,
  PublishSharedBotPublicShareResponse,
  ReviewedSharedBotVersion,
  ReviewedUpdateSharedBotBody,
  SharedBotDetail,
  SharedBotPublicShareInfo,
} from '@canopy/protocol/bots';
import {
  CanopyCloudClientError,
  requestCanopyCloudJson,
  requestCanopyCloudNoContent,
  resolveCanopyCloudCredentialContext,
  type CanopyCloudCredentialContext,
} from '../../canopy-cloud/client';
import { getCanopyCloudBaseUrl } from '../../canopy-cloud/config';

const BOTS_API = '/api/v1/bots';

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

/**
 * Every call takes the one credential its share operation resolved at its
 * start (CAN-9525 R2), so a sign-in change mid-operation can't send part of
 * it, or its rollback, as another account.
 */
export interface BotShareClient {
  get: (
    sharedBotId: string,
    credential: CanopyCloudCredentialContext,
  ) => Promise<SharedBotDetail>;
  /**
   * Rule Q: creates through the keyed route, idempotent on the account and
   * `body.createKey`; a repeat returns the shared Bot the first one made. A
   * server before it answers 405 and writes nothing.
   */
  create: (
    body: KeyedCreateSharedBotBody,
    credential: CanopyCloudCredentialContext,
  ) => Promise<SharedBotDetail>;
  /** Updates only the reviewed version (rule R4); 409 for another one. */
  update: (
    sharedBotId: string,
    body: ReviewedUpdateSharedBotBody,
    credential: CanopyCloudCredentialContext,
  ) => Promise<SharedBotDetail>;
  /**
   * Publishes the public link of the cloud copy at the `reviewed` content
   * hash, revision and public link (null for none); the cloud refuses
   * another version with a 409.
   */
  publishPublic: (
    sharedBotId: string,
    reviewed: {
      readonly contentHash: string;
      readonly updatedAt: string;
      readonly publicShareId: string | null;
    },
    credential: CanopyCloudCredentialContext,
  ) => Promise<PublishedPublicLink>;
  remove: (
    sharedBotId: string,
    credential: CanopyCloudCredentialContext,
  ) => Promise<void>;
  /**
   * Rule Q′: Stop sharing for a keyed create whose outcome is unknown. The
   * cloud claims the key as stopped and deletes the shared Bot it made, if
   * any; the same key never creates a share after it. Idempotent.
   */
  fence: (
    createKey: string,
    credential: CanopyCloudCredentialContext,
  ) => Promise<void>;
}

/**
 * A published public link, and the shared Bot's revision after it: a link
 * is a new revision of the cloud row (CAN-9525 rule R1).
 */
export interface PublishedPublicLink {
  readonly publicShare: SharedBotPublicShareInfo;
  /**
   * Null when the reply carries no revision (`botUpdatedAt`): a server
   * before CAN-9525 ignores the reviewed version and publishes whatever row
   * it holds, so the link isn't confirmed to be the reviewed one (rule R2).
   */
  readonly revision: string | null;
}

export const botShareClient: BotShareClient = {
  get: (sharedBotId, credentialContext) =>
    requestCanopyCloudJson<SharedBotDetail>(botPath(sharedBotId), {
      credentialContext,
    }),
  create: (body, credentialContext) =>
    requestCanopyCloudJson<SharedBotDetail>(`${BOTS_API}/keyed`, {
      method: 'POST',
      body: JSON.stringify(body),
      credentialContext,
    }),
  update: (sharedBotId, body, credentialContext) =>
    requestCanopyCloudJson<SharedBotDetail>(
      reviewedPath(botPath(sharedBotId)),
      {
        method: 'PUT',
        body: JSON.stringify(body),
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
