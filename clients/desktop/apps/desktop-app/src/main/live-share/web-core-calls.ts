import { app } from 'electron';
import { createCanopyClient, type CanopyClient } from '@canopy/core-client';
import {
  CORE_LIVE_SHARE_INSTRUCTIONS,
  CORE_LIVE_SHARE_QUERIES,
  CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
  CORE_TRANSPORT_QUERY_DEFINITIONS,
  LIVE_SHARE_READ_FEATURES,
  composeCanopyInstructionRegistries,
  composeCanopyQueryRegistries,
  type LiveShare,
  type LiveShareAudience,
  type LiveShareAudienceInput,
  type LiveShareCreateParams,
  type LiveShareSharedWithMeResult,
  type LiveShareViewer,
  type LiveShareViewerListResult,
} from '@canopy/protocol/canopy-core';
import { connectWebCore } from '../canopy-cloud/web-core-connection';
import { createLiveShareIdentityFallback } from './identity-fallback';
import { desktopWebCoreBindingOptions } from '../ipc/cloud-chats';

const CALL_TIMEOUT_MS = 20_000;

const DEFINITIONS = {
  queries: composeCanopyQueryRegistries(
    CORE_TRANSPORT_QUERY_DEFINITIONS,
    CORE_LIVE_SHARE_QUERIES,
  ),
  instructions: composeCanopyInstructionRegistries(
    CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
    CORE_LIVE_SHARE_INSTRUCTIONS,
  ),
  streams: {},
};

type Client = CanopyClient<
  (typeof DEFINITIONS)['queries'],
  (typeof DEFINITIONS)['instructions']
>;

async function withClient<T>(call: (client: Client) => Promise<T>): Promise<T> {
  const binding = {
    ...desktopWebCoreBindingOptions(),
    isEnabled: (): boolean => true,
  };
  const signal = AbortSignal.timeout(CALL_TIMEOUT_MS);
  const client: Client = await createCanopyClient({
    connection: await connectWebCore(binding, signal),
    clientName: 'canopy-desktop-live-share',
    clientVersion: app.getVersion(),
    definitions: DEFINITIONS,
    signal,
  });
  try {
    return await call(client);
  } finally {
    await client.close();
  }
}

const withIdentity = createLiveShareIdentityFallback();

const VIEWER_LIST_FEATURES = [
  LIVE_SHARE_READ_FEATURES.identity,
  LIVE_SHARE_READ_FEATURES.audience,
];
const SHARED_WITH_ME_FEATURES = [
  LIVE_SHARE_READ_FEATURES.identity,
  LIVE_SHARE_READ_FEATURES.activity,
  LIVE_SHARE_READ_FEATURES.audience,
];

const DISMISS = 'core.liveShare.sharedWithMe.dismiss';
const SET_AUDIENCE = 'core.liveShare.share.audience.set';

export interface LiveShareSharedWithMePage extends LiveShareSharedWithMeResult {
  readonly dismissable: boolean;
}

function sharedWithMePage(
  client: Client,
  result: LiveShareSharedWithMeResult,
): LiveShareSharedWithMePage {
  return { ...result, dismissable: client.manifest.has('operations', DISMISS) };
}

export function errorField(
  error: unknown,
  field: 'code' | 'kind',
): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const payload: unknown = 'payload' in error ? error.payload : error;
  if (typeof payload !== 'object' || payload === null || !(field in payload))
    return undefined;
  const value: unknown = Reflect.get(payload, field);
  return typeof value === 'string' ? value : undefined;
}

export interface LiveShareWebCore {
  createShare(params: LiveShareCreateParams): Promise<LiveShare>;
  deleteShare(shareId: string): Promise<boolean>;
  addViewer(shareId: string, email: string): Promise<LiveShareViewer>;
  removeViewer(shareId: string, viewerId: string): Promise<boolean>;
  listViewers(shareId: string): Promise<LiveShareViewerListResult>;
  sharedWithMe(cursor?: string): Promise<LiveShareSharedWithMePage>;
  openSharedWithMe(grantId: string): Promise<boolean>;
  touchShare(shareId: string): Promise<boolean>;
  dismissSharedWithMe(grantId: string): Promise<boolean>;
  setAudience?(
    shareId: string,
    audience: LiveShareAudienceInput,
  ): Promise<LiveShareAudience | null>;
  audienceAvailable?(): Promise<boolean>;
}

export const LIVE_SHARE_WEB_CORE: LiveShareWebCore = {
  createShare: (params) =>
    withClient((client) =>
      client.instruction('core.liveShare.share.create', params),
    ),
  deleteShare: (shareId) =>
    withClient(
      async (client) =>
        (await client.instruction('core.liveShare.share.delete', { shareId }))
          .deleted,
    ),
  addViewer: (shareId, email) =>
    withClient((client) =>
      client.instruction('core.liveShare.viewer.add', { shareId, email }),
    ),
  removeViewer: (shareId, viewerId) =>
    withClient(
      async (client) =>
        (
          await client.instruction('core.liveShare.viewer.remove', {
            shareId,
            viewerId,
          })
        ).removed,
    ),
  listViewers: (shareId) =>
    withIdentity(
      () =>
        withClient((client) =>
          client.query('core.liveShare.viewer.list', {
            shareId,
            features: VIEWER_LIST_FEATURES,
          }),
        ),
      () =>
        withClient((client) =>
          client.query('core.liveShare.viewer.list', { shareId }),
        ),
    ),
  touchShare: (shareId) =>
    withClient(
      async (client) =>
        (await client.instruction('core.liveShare.share.touch', { shareId }))
          .touched,
    ),
  openSharedWithMe: (grantId) =>
    withClient(
      async (client) =>
        (
          await client.instruction('core.liveShare.sharedWithMe.open', {
            grantId,
          })
        ).accepted,
    ),
  dismissSharedWithMe: (grantId) =>
    withClient(
      async (client) =>
        (await client.instruction(DISMISS, { grantId })).dismissed,
    ),
  setAudience: (shareId, audience) =>
    withClient(async (client) =>
      client.manifest.has('operations', SET_AUDIENCE)
        ? (await client.instruction(SET_AUDIENCE, { shareId, audience }))
            .audience
        : null,
    ),
  audienceAvailable: () =>
    withClient((client) =>
      Promise.resolve(client.manifest.has('operations', SET_AUDIENCE)),
    ),
  sharedWithMe: (cursor) =>
    withIdentity(
      () =>
        withClient(async (client) =>
          sharedWithMePage(
            client,
            await client.query('core.liveShare.sharedWithMe.list', {
              ...(cursor !== undefined && { cursor }),
              features: SHARED_WITH_ME_FEATURES,
            }),
          ),
        ),
      () =>
        withClient(async (client) =>
          sharedWithMePage(
            client,
            await client.query(
              'core.liveShare.sharedWithMe.list',
              cursor === undefined ? {} : { cursor },
            ),
          ),
        ),
    ),
};
