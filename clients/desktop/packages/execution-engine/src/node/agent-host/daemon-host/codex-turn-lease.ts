import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CODEX_OWN_KEY_PROVIDER,
  readCodexOwnKeyConfig,
  type WorkerAgentTurnRoutingRoute,
  type WorkerAgentTurnCredentialLease,
} from '@canopy/protocol/canopy-core';
import { DEFAULT_CODEX_MODEL } from '@canopy/protocol/chat-models';
import {
  isCodexConfig,
  type CodexConfig,
} from '../../../lib/codex-model-config';
import {
  CODEX_GATEWAY_REASONING_ROUTE_FAMILY_PREFIX,
  CODEX_NATIVE_REASONING_ROUTE_FAMILY,
  resolveCodexOllamaReasoningRouteFamily,
  resolveGatewayModelEntry,
} from '../../../lib/gateway-model-availability';
import { buildCodexCompatibleOllamaConfig } from '../../../lib/ollama-codex-config';
import type { CodexRuntimeService } from '../../codex-runtime/runtime-service';

export interface CodexTurnLease {
  readonly leaseId: string;
  readonly codexConfig: Readonly<Record<string, unknown>>;
  readonly codexProxyWindow?: WorkerAgentTurnCredentialLease['codexProxyWindow'];
}

export interface CodexLocalTurn {
  readonly leaseId: string;
  readonly port: number;
  readonly model: string;
}

export interface CodexTurnLeaseHold {
  release(): void;
  onLost?(listener: () => void): void;
}

type BilledRoute = Exclude<WorkerAgentTurnRoutingRoute, 'native_subscription'>;

const LEASED_PROVIDER: Readonly<Record<BilledRoute, string>> = {
  ai_credits: 'canopy_ai_credits',
  account_proxy: 'canopy_account_proxy',
  model_gateway: 'canopy_org_gateway',
};

export interface CodexLeasedProvider {
  readonly config: CodexConfig;
  readonly model: string;
}

export function codexLeasedProvider(
  route: BilledRoute,
  lease: CodexTurnLease,
  chatModel: string,
): CodexLeasedProvider | null {
  const { model, ...block } = lease.codexConfig;
  if (!isCodexConfig(block) || block.model_provider !== LEASED_PROVIDER[route])
    return null;
  if (route === 'account_proxy')
    return model === undefined ? { config: block, model: chatModel } : null;
  return typeof model === 'string' && model.length > 0
    ? { config: block, model }
    : null;
}

export function codexOwnKeyProvider(
  lease: CodexTurnLease | undefined,
  model: string,
): (CodexLeasedProvider & { readonly usesSignIn: boolean }) | null {
  const config = readCodexOwnKeyConfig(lease?.codexConfig);
  return config
    ? {
        config,
        model,
        usesSignIn:
          config.model_providers[CODEX_OWN_KEY_PROVIDER].requires_openai_auth,
      }
    : null;
}

export function codexLocalProvider(
  turn: CodexLocalTurn | undefined,
): CodexLeasedProvider | null {
  if (!turn) return null;
  const { model: _model, ...config } = buildCodexCompatibleOllamaConfig(
    turn.port,
    turn.model,
  );
  void _model;
  return { config, model: turn.model };
}

export function codexRouteFamily(
  route: WorkerAgentTurnRoutingRoute | 'ollama',
  model: string,
): string {
  if (route === 'ollama') return resolveCodexOllamaReasoningRouteFamily(model);
  return route === 'native_subscription' || route === 'account_proxy'
    ? CODEX_NATIVE_REASONING_ROUTE_FAMILY
    : `${CODEX_GATEWAY_REASONING_ROUTE_FAMILY_PREFIX}${model.split('/')[0] ?? model}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export interface CodexGatewayCatalogs {
  pathFor(model: string, gatewayId: string): Promise<string | undefined>;
  close(): Promise<void>;
}

export function createCodexGatewayCatalogs(
  runtime: () => Pick<CodexRuntimeService, 'getBundledModelCatalog'>,
): CodexGatewayCatalogs {
  const paths = new Map<string, Promise<string | undefined>>();
  const directories = new Set<string>();
  const make = async (
    model: string,
    gatewayId: string,
  ): Promise<string | undefined> => {
    const bundled = await runtime().getBundledModelCatalog();
    if (!isRecord(bundled) || !Array.isArray(bundled.models)) return undefined;
    const models = (bundled.models as unknown[]).filter(isRecord);
    const known = (slug: string): Record<string, unknown> | undefined =>
      models.find((each) => each.slug === slug);
    const profile = known(model) ?? known(DEFAULT_CODEX_MODEL) ?? models[0];
    if (!profile) return undefined;
    const contextWindow = resolveGatewayModelEntry(model)?.contextWindow;
    const directory = await mkdtemp(
      join(tmpdir(), 'canopy-codex-gateway-models-'),
    );
    directories.add(directory);
    const path = join(directory, 'models.json');
    await writeFile(
      path,
      JSON.stringify({
        ...bundled,
        models: [
          ...models.filter((each) => each.slug !== gatewayId),
          {
            ...profile,
            slug: gatewayId,
            ...(contextWindow !== undefined && {
              context_window: contextWindow,
            }),
            use_responses_lite: false,
            tool_mode: null,
          },
        ],
      }),
      { encoding: 'utf8', mode: 0o600 },
    );
    return path;
  };
  return {
    pathFor: (model, gatewayId) => {
      const key = JSON.stringify([model, gatewayId]);
      const known = paths.get(key);
      if (known) return known;
      const made = make(model, gatewayId).catch(() => {
        paths.delete(key);
        return undefined;
      });
      paths.set(key, made);
      return made;
    },
    close: async () => {
      await Promise.all(paths.values());
      paths.clear();
      await Promise.all(
        [...directories].map((directory) =>
          rm(directory, { recursive: true, force: true }).catch(
            () => undefined,
          ),
        ),
      );
      directories.clear();
    },
  };
}
