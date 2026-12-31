import type {
  CodexSpeedCatalog,
  CodexSpeedCatalogModel,
} from '../types/codex-speed-capabilities';
import {
  isCodexSpeedRouteCatalogBacked,
  matchCodexSpeedCatalogModel,
  type CodexSpeedRouteFacts,
} from './codex-speed-availability';
import {
  CODEX_CONTEXT_WINDOW_FLOOR,
  type CodexContextWindowSetting,
} from '@canopy/protocol/agent-model-config';

export {
  CODEX_CONTEXT_WINDOW_FLOOR,
  isCodexContextWindowSetting,
} from '@canopy/protocol/agent-model-config';
export type { CodexContextWindowSetting } from '@canopy/protocol/agent-model-config';

export const CODEX_LONG_CONTEXT_THRESHOLD = 272_000;

const CODEX_AUTO_COMPACT_PERCENT = 90;
const CODEX_DEFAULT_USABLE_PERCENT = 95;

export interface CodexContextWindowBounds {
  defaultTokens: number;
  maxTokens: number;
  autoCompactTokenLimit?: number;
  usablePercent: number;
}

export type CodexContextWindowSupport =
  | { kind: 'adjustable'; bounds: CodexContextWindowBounds }
  | { kind: 'fixed'; bounds: CodexContextWindowBounds }
  | {
      kind: 'unavailable';
      reason: 'route' | 'catalog' | 'model';
    };

function match(
  models: CodexSpeedCatalogModel[],
  route: CodexSpeedRouteFacts,
): CodexSpeedCatalogModel | undefined {
  const candidates = [
    route.runtimeModel,
    ...(route.equivalentModels ?? []),
  ].filter((candidate): candidate is string => typeof candidate === 'string');
  const found = matchCodexSpeedCatalogModel({ models }, candidates);
  return found.kind === 'match' ? found.model : undefined;
}

export function resolveCodexContextWindowSupport(
  catalog: CodexSpeedCatalog | null,
  route: CodexSpeedRouteFacts,
): CodexContextWindowSupport {
  if (!isCodexSpeedRouteCatalogBacked(route)) {
    return { kind: 'unavailable', reason: 'route' };
  }
  if (!catalog || catalog.status !== 'ready') {
    return { kind: 'unavailable', reason: 'catalog' };
  }
  const native = match(catalog.models, route);
  if (native?.contextWindow && route.routeProfile === 'account-proxy') {
    const proxyCatalog = catalog.routes?.['account-proxy'];
    if (!proxyCatalog || proxyCatalog.status !== 'ready') {
      return { kind: 'unavailable', reason: 'catalog' };
    }
    const proxy = match(proxyCatalog.models, route);
    return codexModelContextWindowSupport(
      native,
      proxy?.maxContextWindow ?? proxy?.contextWindow ?? null,
    );
  }
  return codexModelContextWindowSupport(native);
}

export function codexModelContextWindowSupport(
  native: CodexSpeedCatalogModel | undefined,
  proxyMax?: number | null,
): CodexContextWindowSupport {
  if (!native?.contextWindow) {
    return { kind: 'unavailable', reason: native ? 'catalog' : 'model' };
  }
  const nativeMax = native.maxContextWindow ?? native.contextWindow;
  const maxTokens = Math.min(
    nativeMax,
    proxyMax === null ? native.contextWindow : (proxyMax ?? nativeMax),
  );
  const bounds: CodexContextWindowBounds = {
    defaultTokens: native.contextWindow,
    maxTokens: Math.max(maxTokens, native.contextWindow),
    usablePercent:
      native.effectiveContextWindowPercent ?? CODEX_DEFAULT_USABLE_PERCENT,
    ...(native.autoCompactTokenLimit
      ? { autoCompactTokenLimit: native.autoCompactTokenLimit }
      : {}),
  };
  return {
    kind: bounds.maxTokens > bounds.defaultTokens ? 'adjustable' : 'fixed',
    bounds,
  };
}

export function resolveCodexContextWindowTokens(
  setting: CodexContextWindowSetting | undefined,
  bounds: CodexContextWindowBounds,
): number {
  const floor = Math.min(CODEX_CONTEXT_WINDOW_FLOOR, bounds.defaultTokens);
  const requested =
    setting === undefined || setting === 'model-default'
      ? bounds.defaultTokens
      : setting === 'standard-pricing'
        ? CODEX_LONG_CONTEXT_THRESHOLD
        : setting === 'maximum'
          ? bounds.maxTokens
          : setting;
  return Math.min(bounds.maxTokens, Math.max(floor, requested));
}

export function codexContextWindowPresets(
  bounds: CodexContextWindowBounds,
): number[] {
  return [CODEX_LONG_CONTEXT_THRESHOLD, bounds.defaultTokens, bounds.maxTokens]
    .filter(
      (tokens, index, all) =>
        tokens <= bounds.maxTokens && all.indexOf(tokens) === index,
    )
    .sort((left, right) => left - right);
}

export function codexUsableContextWindow(
  configuredTokens: number,
  bounds: Pick<CodexContextWindowBounds, 'usablePercent'>,
): number {
  return Math.floor((configuredTokens * bounds.usablePercent) / 100);
}

export function codexAutoCompactTokens(
  configuredTokens: number,
  bounds: Pick<CodexContextWindowBounds, 'autoCompactTokenLimit'>,
): number {
  const limit = Math.floor(
    (configuredTokens * CODEX_AUTO_COMPACT_PERCENT) / 100,
  );
  return bounds.autoCompactTokenLimit
    ? Math.min(bounds.autoCompactTokenLimit, limit)
    : limit;
}

export interface CodexContextWindowThreadConfig {
  model_context_window: number;
  model_auto_compact_token_limit?: number;
}

export function codexContextWindowThreadConfig(
  setting: CodexContextWindowSetting | undefined,
  support: CodexContextWindowSupport,
): CodexContextWindowThreadConfig | undefined {
  if (support.kind !== 'adjustable') return undefined;
  const tokens = resolveCodexContextWindowTokens(setting, support.bounds);
  if (tokens === support.bounds.defaultTokens) return undefined;
  return {
    model_context_window: tokens,
    ...(support.bounds.autoCompactTokenLimit
      ? {
          model_auto_compact_token_limit: Math.floor(
            (tokens * CODEX_AUTO_COMPACT_PERCENT) / 100,
          ),
        }
      : {}),
  };
}
