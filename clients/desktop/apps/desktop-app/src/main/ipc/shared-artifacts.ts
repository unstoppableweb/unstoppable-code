import {
  LIVE_ARTIFACT_ERROR_CODES,
  LiveArtifactSourceSchema,
  LiveArtifactWorkspaceSchema,
  SharedArtifactAudienceInputSchema,
  SharedArtifactListParamsSchema,
  SharedArtifactPeopleAddParamsSchema,
  SharedArtifactPeopleRemoveParamsSchema,
  SharedArtifactRenameParamsSchema,
  SharedArtifactTakedownParamsSchema,
  type AnySharedArtifact,
  type AnySharedArtifactGetResult,
  type AnySharedArtifactListResult,
  type LiveArtifact,
  type SharedArtifact,
  type SharedArtifactGetResult,
  type SharedArtifactListResult,
  type SharedArtifactPeople,
  type SharedArtifactPeopleAddResult,
  type SharedArtifactPeopleRemoveResult,
} from '@canopy/protocol/canopy-core';
import {
  IPC_CHANNELS,
  type SharedArtifactIpcResult,
  type SharedArtifactLiveIpcRefusal,
  type SharedArtifactLiveServing,
} from '@canopy/desktop-shared/types';
import { sharedArtifactSourceSchema } from '@canopy/desktop-shared/lib/sharing-action-schema';
import { BRAND } from '@canopy/brand/current';
import { marketplaceShareOrigin } from '@canopy/protocol/marketplace';
import type { SharedArtifactSourceLookup } from '@canopy/protocol/shared-artifacts';
import { z } from 'zod';
import type {
  RendererRelayEvent,
  RendererRelaySurfaceResolution,
} from '../canopy-runtime/renderer-relay/relay';
import type { RendererRelaySurface } from '../canopy-runtime/renderer-relay/surface-allowlist';
import {
  forSharedArtifactAccount,
  requireSharedArtifactAccount,
  type SharedArtifactAccount,
} from '../shared-artifacts/gate';
import {
  createSharedArtifactHostedClient,
  SharedArtifactHostedError,
  sharedArtifactFailure,
  toSharedArtifactFailure,
  type SharedArtifactFailure,
  type SharedArtifactHostedClient,
  type SharedArtifactPosterBytes,
} from '../shared-artifacts/hosted-client';
import {
  liveArtifactServingRows,
  shareLiveArtifactFromBrowser,
  type LiveArtifactBrowserShareFailure,
} from '../shared-artifacts/live-browser-share';
import {
  listServedLiveArtifacts,
  renameArtifact,
  shareLiveArtifact,
  unshareArtifact,
} from '../lib/daemon-live-artifacts-route';
import { readSharedArtifactPageTitle } from '../shared-artifacts/worker-sources';
import {
  getAgentShareRegistry,
  settleAgentShare,
} from '../shared-artifacts/agent-shares';
import {
  getSharedArtifactPublisher,
  MAX_SHARED_ARTIFACT_UI_KEY_LENGTH,
} from '../shared-artifacts/publish';
import { registerIpcHandler } from './register';

const SHARED_ARTIFACT_SURFACES: Readonly<
  Record<RendererRelaySurface, boolean>
> = {
  main: true,
  'app-advisor': true,
};

const key = z.string().min(1).max(MAX_SHARED_ARTIFACT_UI_KEY_LENGTH);
const artifactId = z.uuid();

const CreateInputSchema = z.strictObject({
  source: sharedArtifactSourceSchema,
  title: z.string().min(1).max(1024),
  audience: SharedArtifactAudienceInputSchema,
  public: z.boolean().optional(),
  idempotencyKey: key,
});
const ReviseInputSchema = z.strictObject({
  artifactId,
  source: sharedArtifactSourceSchema,
  idempotencyKey: key,
});
const includeLive = z.literal(true).optional();
const GetOptionsSchema = z.strictObject({ includeLive }).optional();
const UpdateAudienceInputSchema = z.strictObject({
  artifactId,
  audience: SharedArtifactAudienceInputSchema,
  idempotencyKey: key,
  includeLive,
});
const SetPublicInputSchema = z.strictObject({
  artifactId,
  public: z.boolean(),
  idempotencyKey: key,
  includeLive,
});
const RenameInputSchema = z.strictObject({
  artifactId,
  title: SharedArtifactRenameParamsSchema.shape.title,
  idempotencyKey: key,
});
const UnshareInputSchema = z.strictObject({ artifactId, idempotencyKey: key });
const AgentShareSettledInputSchema = z.strictObject({ agentShareId: z.uuid() });
const TakedownInputSchema = z.strictObject({
  artifactId,
  action: SharedArtifactTakedownParamsSchema.shape.action,
  idempotencyKey: key,
  includeLive,
});
const LiveShareInputSchema = z.strictObject({
  source: LiveArtifactSourceSchema,
  title: z.string().min(1).max(1024),
  audience: SharedArtifactAudienceInputSchema.optional(),
  public: z.boolean().optional(),
  artifactId: artifactId.optional(),
  idempotencyKey: key,
});

const PeopleRequestSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('list'), artifactId }),
  z.strictObject({
    type: z.literal('add'),
    artifactId,
    emails: SharedArtifactPeopleAddParamsSchema.shape.emails,
  }),
  z.strictObject({
    type: z.literal('remove'),
    artifactId,
    personId: SharedArtifactPeopleRemoveParamsSchema.shape.personId,
  }),
]);

const LIVE_CODE_REFUSALS: Readonly<
  Partial<Record<string, SharedArtifactLiveIpcRefusal>>
> = {
  [LIVE_ARTIFACT_ERROR_CODES.disabled]: 'disabled',
  [LIVE_ARTIFACT_ERROR_CODES.tooMany]: 'tooMany',
  [LIVE_ARTIFACT_ERROR_CODES.notConnected]: 'notConnected',
  [LIVE_ARTIFACT_ERROR_CODES.portInUse]: 'portInUse',
};

function ipcFailure(
  error: unknown,
): SharedArtifactFailure & { readonly live?: SharedArtifactLiveIpcRefusal } {
  const failure = toSharedArtifactFailure(error);
  const live =
    error instanceof SharedArtifactHostedError && error.liveCode !== undefined
      ? LIVE_CODE_REFUSALS[error.liveCode]
      : undefined;
  return live === undefined ? failure : { kind: failure.kind, live };
}

class LiveShareRefusedError extends Error {
  public constructor(public readonly failure: LiveArtifactBrowserShareFailure) {
    super('Live artifact share refused.');
    this.name = 'LiveShareRefusedError';
  }
}

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw sharedArtifactFailure('invalid_argument');
  return parsed.data;
}

export function registerSharedArtifactsHandlers(
  resolveSurface: (event: RendererRelayEvent) => RendererRelaySurfaceResolution,
): void {
  const publisher = getSharedArtifactPublisher();
  const requireAppWindow = (event: RendererRelayEvent): void => {
    let trusted = false;
    try {
      trusted =
        SHARED_ARTIFACT_SURFACES[resolveSurface(event).surface] === true;
    } catch {}
    if (!trusted) throw sharedArtifactFailure('permission_denied');
  };
  const answer = async <T>(
    event: RendererRelayEvent,
    run: () => Promise<T>,
  ): Promise<SharedArtifactIpcResult<T>> => {
    try {
      requireAppWindow(event);
      return { ok: true, value: await run() };
    } catch (error) {
      if (error instanceof LiveShareRefusedError)
        return { ok: false, ...error.failure };
      return { ok: false, ...ipcFailure(error) };
    }
  };
  const hosted = async (): Promise<{
    account: SharedArtifactAccount;
    client: SharedArtifactHostedClient;
  }> => {
    const account = await requireSharedArtifactAccount();
    return {
      account,
      client: createSharedArtifactHostedClient(account.credentials),
    };
  };

  registerIpcHandler<
    [unknown, unknown],
    SharedArtifactIpcResult<
      SharedArtifactGetResult | AnySharedArtifactGetResult
    >
  >(IPC_CHANNELS.sharedArtifactsGet, (event, id, options) =>
    answer(event, async () => {
      const valid = parse(artifactId, id);
      const { client } = await hosted();
      return parse(GetOptionsSchema, options)?.includeLive === true
        ? client.anyGet(valid)
        : client.get({ artifactId: valid });
    }),
  );
  registerIpcHandler<
    [unknown],
    SharedArtifactIpcResult<SharedArtifactPosterBytes>
  >(IPC_CHANNELS.sharedArtifactsReadPoster, (event, id) =>
    answer(event, async () => {
      const valid = parse(artifactId, id);
      return (await hosted()).client.readPoster(valid);
    }),
  );
  registerIpcHandler<
    [unknown],
    SharedArtifactIpcResult<
      SharedArtifactListResult | AnySharedArtifactListResult
    >
  >(IPC_CHANNELS.sharedArtifactsList, (event, params) =>
    answer(event, async () => {
      const { includeLive: live, ...valid } = parse(
        SharedArtifactListParamsSchema,
        params,
      );
      const { client } = await hosted();
      return live === true ? client.anyList(valid) : client.list(valid);
    }),
  );
  registerIpcHandler<[unknown], SharedArtifactIpcResult<SharedArtifact>>(
    IPC_CHANNELS.sharedArtifactsCreate,
    (event, input) =>
      answer(event, () => publisher.create(parse(CreateInputSchema, input))),
  );
  registerIpcHandler<[unknown], SharedArtifactIpcResult<SharedArtifact>>(
    IPC_CHANNELS.sharedArtifactsRevise,
    (event, input) =>
      answer(event, () => publisher.revise(parse(ReviseInputSchema, input))),
  );
  registerIpcHandler<[unknown], SharedArtifactIpcResult<SharedArtifact | null>>(
    IPC_CHANNELS.sharedArtifactsFindBySource,
    (event, source) =>
      answer(event, () =>
        publisher.findBySource(parse(sharedArtifactSourceSchema, source)),
      ),
  );
  registerIpcHandler<
    [unknown],
    SharedArtifactIpcResult<SharedArtifactSourceLookup>
  >(IPC_CHANNELS.sharedArtifactsFindSource, (event, id) =>
    answer(event, () => publisher.findSource(parse(artifactId, id))),
  );
  registerIpcHandler<[unknown], SharedArtifactIpcResult<string | null>>(
    IPC_CHANNELS.sharedArtifactsPageTitle,
    (event, source) =>
      answer(event, async () => {
        const valid = parse(sharedArtifactSourceSchema, source);
        await requireSharedArtifactAccount();
        return readSharedArtifactPageTitle(valid);
      }),
  );
  registerIpcHandler<[unknown], SharedArtifactIpcResult<boolean>>(
    IPC_CHANNELS.sharedArtifactsAgentShareSettled,
    (event, input) =>
      answer(event, async () => {
        const { agentShareId } = parse(AgentShareSettledInputSchema, input);
        const { accountId } = await requireSharedArtifactAccount();
        return settleAgentShare(agentShareId, {
          registry: getAgentShareRegistry(),
          findBySource: (source) => publisher.findBySource(source),
          origin: () =>
            forSharedArtifactAccount(accountId, ({ credentials }) =>
              marketplaceShareOrigin(credentials.baseUrl),
            ),
          deliver: async (message) => {
            const { deliverGeneratedWatcherMessageToChat } =
              await import('../services/watcher-chat-delivery');
            return deliverGeneratedWatcherMessageToChat(message);
          },
          brand: {
            displayName: BRAND.displayName,
            toolNamespace: BRAND.tools.namespace,
          },
        });
      }),
  );
  registerIpcHandler<
    [unknown],
    SharedArtifactIpcResult<SharedArtifact | AnySharedArtifact>
  >(IPC_CHANNELS.sharedArtifactsUpdateAudience, (event, input) =>
    answer(event, async () => {
      const valid = parse(UpdateAudienceInputSchema, input);
      const { client } = await hosted();
      const params = {
        artifactId: valid.artifactId,
        audience: valid.audience,
        _meta: { idempotencyKey: valid.idempotencyKey },
      };
      return valid.includeLive === true
        ? client.anyUpdateAudience(params)
        : client.updateAudience(params);
    }),
  );
  registerIpcHandler<
    [unknown],
    SharedArtifactIpcResult<SharedArtifact | AnySharedArtifact>
  >(IPC_CHANNELS.sharedArtifactsSetPublic, (event, input) =>
    answer(event, async () => {
      const valid = parse(SetPublicInputSchema, input);
      const { client } = await hosted();
      const params = {
        artifactId: valid.artifactId,
        public: valid.public,
        _meta: { idempotencyKey: valid.idempotencyKey },
      };
      return valid.includeLive === true
        ? client.anySetPublic(params)
        : client.setPublic(params);
    }),
  );
  registerIpcHandler<[unknown], SharedArtifactIpcResult<AnySharedArtifact>>(
    IPC_CHANNELS.sharedArtifactsRename,
    (event, input) =>
      answer(event, async () => {
        const valid = parse(RenameInputSchema, input);
        const { accountId } = await requireSharedArtifactAccount();
        const outcome = await renameArtifact({ accountId, ...valid });
        if (outcome.status === 'refused')
          throw new SharedArtifactHostedError(outcome);
        return outcome.artifact;
      }),
  );
  registerIpcHandler<
    [unknown],
    SharedArtifactIpcResult<{ readonly unshared: boolean }>
  >(IPC_CHANNELS.sharedArtifactsUnshare, (event, input) =>
    answer(event, async () => {
      const valid = parse(UnshareInputSchema, input);
      const { accountId } = await requireSharedArtifactAccount();
      const outcome = await unshareArtifact({ accountId, ...valid });
      if (outcome.status === 'refused')
        throw new SharedArtifactHostedError(outcome);
      await publisher.forgetArtifact(accountId, valid.artifactId);
      return { unshared: outcome.unshared };
    }),
  );
  registerIpcHandler<
    [unknown],
    SharedArtifactIpcResult<SharedArtifact | AnySharedArtifact>
  >(IPC_CHANNELS.sharedArtifactsTakedown, (event, input) =>
    answer(event, async () => {
      const valid = parse(TakedownInputSchema, input);
      const { client } = await hosted();
      const params = {
        artifactId: valid.artifactId,
        action: valid.action,
        _meta: { idempotencyKey: valid.idempotencyKey },
      };
      return valid.includeLive === true
        ? client.anyTakedown(params)
        : client.takedown(params);
    }),
  );
  registerIpcHandler<[unknown], SharedArtifactIpcResult<LiveArtifact>>(
    IPC_CHANNELS.sharedArtifactsLiveShare,
    (event, input) =>
      answer(event, async () => {
        const valid = parse(LiveShareInputSchema, input);
        await requireSharedArtifactAccount();
        const shared = await shareLiveArtifactFromBrowser(
          (share) => shareLiveArtifact(share),
          valid,
        );
        if (!shared.ok) throw new LiveShareRefusedError(shared.failure);
        return shared.artifact;
      }),
  );
  registerIpcHandler<
    [unknown],
    SharedArtifactIpcResult<
      | SharedArtifactPeople
      | SharedArtifactPeopleAddResult
      | SharedArtifactPeopleRemoveResult
    >
  >(IPC_CHANNELS.sharedArtifactsPeople, (event, input) =>
    answer(event, async () => {
      const request = parse(PeopleRequestSchema, input);
      const { client } = await hosted();
      switch (request.type) {
        case 'list':
          return client.peopleList({ artifactId: request.artifactId });
        case 'add':
          return client.peopleAdd({
            artifactId: request.artifactId,
            emails: request.emails,
          });
        case 'remove':
          return client.peopleRemove({
            artifactId: request.artifactId,
            personId: request.personId,
          });
      }
    }),
  );
  registerIpcHandler<
    [unknown],
    SharedArtifactIpcResult<readonly SharedArtifactLiveServing[]>
  >(IPC_CHANNELS.sharedArtifactsLiveServed, (event, input) =>
    answer(event, async () => {
      const workspace = parse(LiveArtifactWorkspaceSchema, input);
      const { accountId } = await requireSharedArtifactAccount();
      return liveArtifactServingRows(
        await listServedLiveArtifacts(accountId, workspace),
      );
    }),
  );
}
