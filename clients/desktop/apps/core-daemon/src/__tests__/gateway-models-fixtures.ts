import { resolveDaemonModelGatewayIndex } from '@canopy/core-runtime/node/model-broker';
import type { AiGatewayModelCatalogResponse } from '@canopy/protocol/ai-gateway-models';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import { parseWorkspaceContext } from '@canopy/protocol/workspace-context';
import {
  createDaemonGatewayModels,
  type DaemonGatewayModels,
} from '../chat-turn-gateway-models';

export const ORG_A = '0b5e1a52-6f0f-4f7e-9d2a-3c1b2a4d5e6f';
export const ORG_B = '7c2d9f10-1a2b-4c3d-8e4f-5a6b7c8d9e0f';
export const TEAM_MODEL = 'team-sonnet';
export const TEAM_CODEX_MODEL = 'team-gpt';
export const CREDITS_MODEL = 'hosted-only-model';
export const teamModelOf = (organizationId: string): string =>
  `${TEAM_MODEL}@${organizationId}`;

export interface GatewayModelsWorld {
  organizations: readonly string[];
  enforced?: boolean;
  unreadable?: boolean;
  undelivered?: boolean;
  hosted?: readonly string[];
  hostedUnreadable?: boolean;
  hostedHarness?: 'claude' | 'codex';
  codexAccount?: readonly string[] | 'unreadable';
  owner?: WorkOwner;
}

const GATEWAY_MODELS = [
  { id: TEAM_MODEL, gatewayId: 'team/sonnet', harness: 'claude' as const },
  { id: TEAM_CODEX_MODEL, gatewayId: 'team/gpt', harness: 'codex' as const },
].map((model) => ({
  ...model,
  label: model.id,
  contextWindow: 200_000,
  supportedThinkingLevels: [],
  toolSchemaProfile: 'standard' as const,
}));

export function gatewayModelsFor(world: GatewayModelsWorld): {
  readonly models: DaemonGatewayModels;
  readonly reads: () => number;
} {
  let reads = 0;
  const models = createDaemonGatewayModels({
    readIndex: () => {
      reads += 1;
      if (world.unreadable)
        return Promise.reject(new Error('The account cannot be read.'));
      return Promise.resolve(
        resolveDaemonModelGatewayIndex({
          accountId: 'acct-1',
          modelGatewayEnforcementUnavailable: world.undelivered === true,
          enforcedSettings: world.organizations.map((organizationId) => ({
            organizationId,
            organizationName: 'Team',
            policies: [
              {
                kind: 'model-gateway',
                baseUrl: 'https://gateway.example.test',
                models: GATEWAY_MODELS,
                enforced: world.enforced === true,
                promptCachePassthrough: false,
              },
            ],
          })),
        } as never),
      );
    },
    readCatalog: () =>
      world.hostedUnreadable
        ? Promise.reject(new Error('The model catalog cannot be read.'))
        : Promise.resolve({
            models: (world.hosted ?? [CREDITS_MODEL]).map((id) => ({
              id,
              recommendedHarness: world.hostedHarness ?? 'claude',
              requiresLocalHarnessSupport: false,
            })),
          } as unknown as AiGatewayModelCatalogResponse),
    readCodexAccountModels: () =>
      world.codexAccount === 'unreadable'
        ? Promise.reject(new Error('Codex did not answer.'))
        : Promise.resolve(new Set(world.codexAccount)),
    owner: ({ executionContext }) =>
      Promise.resolve(
        executionContext == null
          ? world.owner
          : (parseWorkspaceContext(executionContext) ?? undefined),
      ),
  });
  return { models, reads: () => reads };
}
