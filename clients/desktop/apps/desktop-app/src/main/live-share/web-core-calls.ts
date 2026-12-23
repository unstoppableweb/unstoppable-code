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
  type LiveShareCreateParams,
  type LiveShareSharedWithMeResult,
  type LiveShareViewer,
  type LiveShareViewerListResult,
} from '@canopy/protocol/canopy-core';
import { connectWebCore } from '../canopy-cloud/web-core-connection';
import { createLiveShareIdentityFallback } from './identity-fallback';
import { desktopWebCoreBindingOptions } from '../ipc/cloud-chats';

/*
 * Electron main's calls to the web core's `core.liveShare.*` (CAN-10166) as
 * the signed-in account: the hosted grant, invite and shared-with-me
 * service. Main is a client here and holds no grant authority; the host's
 * own grant list is core-daemon's (`core.liveShareHost.*`).
 */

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
  // Not behind the cloud chats flag: the web core gates these itself (D27).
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

const IDENTITY = [LIVE_SHARE_READ_FEATURES.identity];

export interface LiveShareWebCore {
  createShare(params: LiveShareCreateParams): Promise<LiveShare>;
  deleteShare(shareId: string): Promise<boolean>;
  addViewer(shareId: string, email: string): Promise<LiveShareViewer>;
  removeViewer(shareId: string, viewerId: string): Promise<boolean>;
  listViewers(shareId: string): Promise<LiveShareViewerListResult>;
  sharedWithMe(cursor?: string): Promise<LiveShareSharedWithMeResult>;
  /** The person opened a share they were invited to (CAN-10562). */
  openSharedWithMe(grantId: string): Promise<boolean>;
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
            features: IDENTITY,
          }),
        ),
      () =>
        withClient((client) =>
          client.query('core.liveShare.viewer.list', { shareId }),
        ),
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
  sharedWithMe: (cursor) =>
    withIdentity(
      () =>
        withClient((client) =>
          client.query('core.liveShare.sharedWithMe.list', {
            ...(cursor !== undefined && { cursor }),
            features: IDENTITY,
          }),
        ),
      () =>
        withClient((client) =>
          client.query(
            'core.liveShare.sharedWithMe.list',
            cursor === undefined ? {} : { cursor },
          ),
        ),
    ),
};
