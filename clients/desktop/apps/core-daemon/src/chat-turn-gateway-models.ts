import {
  daemonGatewayRequirementForOwner,
  daemonOwnerGatewayNames,
  listDaemonGatewayModels,
  type DaemonModelGatewayIndex,
} from '@canopy/core-runtime/node/model-broker';
import type { AiGatewayModelCatalogResponse } from '@canopy/protocol/ai-gateway-models';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import {
  ownerGatewayModelId,
  parseOrgGatewayModelId,
} from '@canopy/protocol/model-gateway/owner-model';
import { daemonProviderOfModel } from './agent-provider-turn-harness';
import { createDaemonPreferenceModelFacts } from './preference-model-facts';

type GatewayHarness = 'claude' | 'codex';

export interface DaemonGatewayModelChat {
  readonly scope: { readonly projectId: string; readonly worktreeId: string };
  readonly executionContext?: string | null;
  readonly provider?: string;
}

export type DaemonGatewayModelRead =
  | {
      readonly kind: 'organization';
      readonly model: string;
      readonly harness?: GatewayHarness;
      readonly unread?: true;
      readonly missesRead?: true;
    }
  | {
      readonly kind: 'credits';
      readonly model: string;
      readonly harness: GatewayHarness;
    }
  | { readonly kind: 'other'; readonly missesRead?: true }
  | {
      readonly kind: 'unconfirmed';
      readonly unread?: true;
      readonly missesRead?: true;
    };

export interface DaemonGatewayModels {
  resolve(
    model: string,
    chat: DaemonGatewayModelChat,
  ): Promise<DaemonGatewayModelRead>;
  harnessOf(model: string): GatewayHarness | undefined;
  refresh(): Promise<void>;
}

export interface DaemonGatewayModelsOptions {
  readonly readIndex: () => Promise<DaemonModelGatewayIndex | undefined>;
  readonly readCatalog: () => Promise<AiGatewayModelCatalogResponse | null>;
  readonly readCodexAccountModels: () => Promise<ReadonlySet<string>>;
  readonly owner: (
    chat: DaemonGatewayModelChat,
  ) => Promise<WorkOwner | undefined>;
}

export const NO_GATEWAY_MODEL: DaemonGatewayModelRead = { kind: 'other' };
const UNCONFIRMED: DaemonGatewayModelRead = { kind: 'unconfirmed' };
const UNREAD: DaemonGatewayModelRead = { kind: 'unconfirmed', unread: true };
const MISSES_READ: DaemonGatewayModelRead = {
  kind: 'unconfirmed',
  missesRead: true,
};

export const missesGatewayRead = (read: DaemonGatewayModelRead): boolean =>
  read.kind !== 'credits' &&
  (read.missesRead === true || (read.kind !== 'other' && read.unread === true));

const modelFacts = createDaemonPreferenceModelFacts({
  platform: process.platform,
});

const isBuiltIn = (model: string): boolean =>
  modelFacts.modelSource(model) !== undefined ||
  daemonProviderOfModel(model) !== undefined;

export function sameChatModel(
  stored: string | undefined,
  sent: string,
): boolean {
  return (
    stored === sent ||
    (stored !== undefined &&
      !isBuiltIn(stored) &&
      parseOrgGatewayModelId(sent)?.modelId === stored)
  );
}

interface Facts {
  readonly index: DaemonModelGatewayIndex | undefined;
  readonly hosted: ReadonlyMap<string, GatewayHarness>;
  readonly hostedUnread: boolean;
}

export function createDaemonGatewayModels(
  options: DaemonGatewayModelsOptions,
): DaemonGatewayModels {
  let last: Facts | undefined;
  const offered = new Set<string>();

  const read = async (): Promise<Facts> => {
    const [index, catalog] = await Promise.all([
      options.readIndex().catch(() => undefined),
      options.readCatalog().catch(() => undefined),
    ]);
    const facts: Facts = {
      index,
      hostedUnread: catalog === undefined,
      hosted: new Map(
        (catalog?.models ?? [])
          .filter((each) => !each.requiresLocalHarnessSupport)
          .map((each) => [each.id, each.recommendedHarness]),
      ),
    };
    for (const id of facts.hosted.keys()) offered.add(id);
    last = facts;
    return facts;
  };

  const organizationModel = (
    model: string,
    organizationId: string,
    index: DaemonModelGatewayIndex | undefined,
  ): DaemonGatewayModelRead => {
    const listed =
      index &&
      listDaemonGatewayModels(index).find((each) => each.modelId === model);
    return {
      kind: 'organization',
      model,
      ...(listed && { harness: listed.model.harness }),
      ...(!index && { unread: true as const }),
      ...(index &&
        !listed &&
        daemonGatewayRequirementForOwner(index, {
          kind: 'organization',
          organizationId,
        }).kind === 'blocked' && { missesRead: true as const }),
    };
  };

  return {
    async resolve(model, chat) {
      if (isBuiltIn(model)) return NO_GATEWAY_MODEL;
      const { index, hosted, hostedUnread } = await read();
      const own = parseOrgGatewayModelId(model);
      if (own) return organizationModel(model, own.organizationId, index);
      const owner = await options.owner(chat).catch(() => undefined);
      const harness = hosted.get(model);
      if (!index) return UNREAD;
      const isListed = listDaemonGatewayModels(index).some(
        (each) => each.model.id === model,
      );
      const required = daemonGatewayRequirementForOwner(index, owner).kind;
      const dependsOnOwner = harness !== undefined || isListed;
      const unconfirmed =
        hostedUnread ||
        required === 'blocked' ||
        (owner === undefined && dependsOnOwner)
          ? MISSES_READ
          : UNCONFIRMED;
      if (harness !== undefined)
        return required !== 'unrestricted'
          ? unconfirmed
          : { kind: 'credits', model, harness };
      const named = ownerGatewayModelId(
        model,
        owner,
        daemonOwnerGatewayNames(index, () => undefined),
      );
      const owned = parseOrgGatewayModelId(named);
      if (owned) return organizationModel(named, owned.organizationId, index);
      if (chat.provider === 'claude' || offered.has(model) || isListed)
        return unconfirmed;
      if (chat.provider !== 'codex')
        return missesGatewayRead(unconfirmed)
          ? { kind: 'other', missesRead: true }
          : NO_GATEWAY_MODEL;
      const account = await options
        .readCodexAccountModels()
        .catch(() => undefined);
      if (!account) return MISSES_READ;
      return account.has(model) ? NO_GATEWAY_MODEL : unconfirmed;
    },

    harnessOf(model) {
      if (isBuiltIn(model)) return undefined;
      if (!last) {
        void read();
        return undefined;
      }
      const { index, hosted } = last;
      const [harness, ...others] = new Set(
        hosted.has(model)
          ? [hosted.get(model)]
          : index
            ? listDaemonGatewayModels(index)
                .filter(
                  (each) => each.modelId === model || each.model.id === model,
                )
                .map((each) => each.model.harness)
            : [],
      );
      return others.length === 0 ? harness : undefined;
    },

    refresh: async () => {
      await read();
    },
  };
}
