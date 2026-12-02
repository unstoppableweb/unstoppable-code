import {
  SharedArtifactAudienceInputSchema,
  SharedArtifactListParamsSchema,
  SharedArtifactTakedownParamsSchema,
  type SharedArtifact,
  type SharedArtifactGetResult,
  type SharedArtifactListResult,
} from '@canopy/protocol/canopy-core';
import {
  IPC_CHANNELS,
  type SharedArtifactIpcResult,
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
  requireSharedArtifactAccount,
  type SharedArtifactAccount,
} from '../shared-artifacts/gate';
import {
  createSharedArtifactHostedClient,
  sharedArtifactFailure,
  toSharedArtifactFailure,
  type SharedArtifactHostedClient,
  type SharedArtifactPosterBytes,
} from '../shared-artifacts/hosted-client';
import { readSharedArtifactPageTitle } from '../shared-artifacts/worker-sources';
import {
  getAgentShareRegistry,
  settleAgentShare,
} from '../shared-artifacts/agent-shares';
import {
  createSharedArtifactPublisher,
  MAX_SHARED_ARTIFACT_UI_KEY_LENGTH,
} from '../shared-artifacts/publish';
import { registerIpcHandler } from './register';

/**
 * Shared artifacts over IPC (CAN-8018, docs/shared-artifacts.md). Main is a
 * client of the hosted service: it reads and prepares sources, uploads them
 * and keeps the source index; the renderer sends locators and keys.
 *
 * Every channel validates its input with the protocol and locator schemas,
 * answers `capability_unavailable` unless `canopy-shared-artifacts` is on and
 * an account is signed in, and serves only this computer's main and
 * Orchestrator windows (`SHARED_ARTIFACT_SURFACES`). No channel is tunneled
 * for Remote Control.
 */

/**
 * Which window pages may call these channels. Every relay surface needs an
 * entry, so a surface added to the resolver later doesn't compile until
 * someone decides here whether it gets the desktop key and local file reads.
 * Admitting the Orchestrator window page is safe because agent-authored HTML
 * never runs as that page: chat visuals render in a sandboxed child frame
 * (`AgentVisualFrame`) and browser pages in their own web contents, and the
 * resolver refuses both.
 */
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
const UpdateAudienceInputSchema = z.strictObject({
  artifactId,
  audience: SharedArtifactAudienceInputSchema,
  idempotencyKey: key,
});
const SetPublicInputSchema = z.strictObject({
  artifactId,
  public: z.boolean(),
  idempotencyKey: key,
});
const UnshareInputSchema = z.strictObject({ artifactId, idempotencyKey: key });
const AgentShareSettledInputSchema = z.strictObject({ agentShareId: z.uuid() });
const TakedownInputSchema = z.strictObject({
  artifactId,
  action: SharedArtifactTakedownParamsSchema.shape.action,
  idempotencyKey: key,
});

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw sharedArtifactFailure('invalid_argument');
  return parsed.data;
}

export function registerSharedArtifactsHandlers(
  resolveSurface: (event: RendererRelayEvent) => RendererRelaySurfaceResolution,
): void {
  const publisher = createSharedArtifactPublisher();
  // The resolver throws for any sender that isn't one of this computer's
  // window pages (an iframe, a Remote Control window, anything unknown).
  const requireAppWindow = (event: RendererRelayEvent): void => {
    let trusted = false;
    try {
      // `=== true`: a surface outside the type reads as undefined, refused.
      trusted =
        SHARED_ARTIFACT_SURFACES[resolveSurface(event).surface] === true;
    } catch {
      // An untrusted sender is refused below.
    }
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
      return { ok: false, ...toSharedArtifactFailure(error) };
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
    [unknown],
    SharedArtifactIpcResult<SharedArtifactGetResult>
  >(IPC_CHANNELS.sharedArtifactsGet, (event, id) =>
    answer(event, async () => {
      const valid = parse(artifactId, id);
      return (await hosted()).client.get({ artifactId: valid });
    }),
  );
  // A gallery tile's poster (CAN-8231): read with the account's key under
  // the content's authorization; the bytes cross as a Uint8Array.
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
    SharedArtifactIpcResult<SharedArtifactListResult>
  >(IPC_CHANNELS.sharedArtifactsList, (event, params) =>
    answer(event, async () => {
      const valid = parse(SharedArtifactListParamsSchema, params);
      return (await hosted()).client.list(valid);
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
  // An agent share's outcome (CAN-8230): the window names only main's id;
  // main reads the source's artifact and builds the link itself.
  registerIpcHandler<[unknown], SharedArtifactIpcResult<boolean>>(
    IPC_CHANNELS.sharedArtifactsAgentShareSettled,
    (event, input) =>
      answer(event, async () => {
        const { agentShareId } = parse(AgentShareSettledInputSchema, input);
        return settleAgentShare(agentShareId, {
          registry: getAgentShareRegistry(),
          findBySource: (source) => publisher.findBySource(source),
          origin: async () =>
            marketplaceShareOrigin(
              (await requireSharedArtifactAccount()).credentials.baseUrl,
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
  registerIpcHandler<[unknown], SharedArtifactIpcResult<SharedArtifact>>(
    IPC_CHANNELS.sharedArtifactsUpdateAudience,
    (event, input) =>
      answer(event, async () => {
        const valid = parse(UpdateAudienceInputSchema, input);
        return (await hosted()).client.updateAudience({
          artifactId: valid.artifactId,
          audience: valid.audience,
          _meta: { idempotencyKey: valid.idempotencyKey },
        });
      }),
  );
  registerIpcHandler<[unknown], SharedArtifactIpcResult<SharedArtifact>>(
    IPC_CHANNELS.sharedArtifactsSetPublic,
    (event, input) =>
      answer(event, async () => {
        const valid = parse(SetPublicInputSchema, input);
        return (await hosted()).client.setPublic({
          artifactId: valid.artifactId,
          public: valid.public,
          _meta: { idempotencyKey: valid.idempotencyKey },
        });
      }),
  );
  registerIpcHandler<
    [unknown],
    SharedArtifactIpcResult<{ readonly unshared: boolean }>
  >(IPC_CHANNELS.sharedArtifactsUnshare, (event, input) =>
    answer(event, async () => {
      const valid = parse(UnshareInputSchema, input);
      const { account, client } = await hosted();
      const result = await client.unshare({
        artifactId: valid.artifactId,
        _meta: { idempotencyKey: valid.idempotencyKey },
      });
      await publisher.forgetArtifact(account.accountId, valid.artifactId);
      return result;
    }),
  );
  registerIpcHandler<[unknown], SharedArtifactIpcResult<SharedArtifact>>(
    IPC_CHANNELS.sharedArtifactsTakedown,
    (event, input) =>
      answer(event, async () => {
        const valid = parse(TakedownInputSchema, input);
        return (await hosted()).client.takedown({
          artifactId: valid.artifactId,
          action: valid.action,
          _meta: { idempotencyKey: valid.idempotencyKey },
        });
      }),
  );
}
