import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { resolveCodexHomeFromEnvironment } from '@canopy/core-platform/codex-home';
import {
  codexContextWindowThreadConfig,
  isCodexContextWindowSetting,
  codexModelContextWindowSupport,
  type CodexContextWindowThreadConfig,
} from '../../../lib/codex-context-window';
import {
  parseCodexSpeedCatalogWireModel,
  matchCodexSpeedCatalogModel,
} from '../../../lib/codex-speed-availability';
import type { CodexSpeedCatalogModel } from '../../../types/codex-speed-capabilities';
import type { CodexRuntimeService } from '../../codex-runtime/runtime-service';
import type { CodexTurnLease } from './codex-turn-lease';
import { resolveModelAlias } from '../../../model-catalog';

const CATALOG_KEPT_MS = 5 * 60_000;

export interface CodexTurnContextWindows {
  configFor(
    model: string,
    setting: unknown,
    signal: AbortSignal,
    proxy?: CodexTurnLease['codexProxyWindow'] | null,
  ): Promise<CodexContextWindowThreadConfig | undefined>;
}

function modelsOf(catalog: unknown): CodexSpeedCatalogModel[] {
  const models: unknown =
    typeof catalog === 'object' && catalog !== null
      ? Reflect.get(catalog, 'models')
      : undefined;
  return Array.isArray(models)
    ? models.flatMap((entry) => parseCodexSpeedCatalogWireModel(entry) ?? [])
    : [];
}

async function signedInAccount(): Promise<string | null> {
  const home = resolveCodexHomeFromEnvironment();
  if (home === null) return null;
  return readFile(join(home, 'auth.json')).then(
    (saved) => createHash('sha256').update(saved).digest('hex'),
    () => null,
  );
}

function untilStopped<Value>(
  work: Promise<Value>,
  signal: AbortSignal,
): Promise<Value | undefined> {
  if (signal.aborted) return Promise.resolve(undefined);
  return new Promise((resolve, reject) => {
    const stop = (): void => resolve(undefined);
    signal.addEventListener('abort', stop, { once: true });
    void work
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', stop));
  });
}

export function createCodexTurnContextWindows(
  runtime: () => Pick<CodexRuntimeService, 'getAccountModelCatalog'>,
  now: () => number = Date.now,
): CodexTurnContextWindows {
  let kept:
    | {
        readonly account: string | null;
        readonly at: number;
        readonly models: Promise<CodexSpeedCatalogModel[]>;
      }
    | undefined;
  const read = async (
    signal: AbortSignal,
  ): Promise<CodexSpeedCatalogModel[]> => {
    const account = await signedInAccount();
    if (signal.aborted) return [];
    if (
      kept &&
      account !== null &&
      kept.account === account &&
      now() - kept.at < CATALOG_KEPT_MS
    )
      return kept.models;
    const reading = {
      account,
      at: now(),
      models: Promise.resolve()
        .then(() => runtime().getAccountModelCatalog())
        .then(modelsOf)
        .catch((): CodexSpeedCatalogModel[] => [])
        .then((models) => {
          if (models.length === 0 && kept === reading) kept = undefined;
          return models;
        }),
    };
    kept = reading;
    return reading.models;
  };
  return {
    configFor: async (model, setting, signal, proxy) => {
      if (!isCodexContextWindowSetting(setting) || setting === 'model-default')
        return undefined;
      if (proxy !== undefined && proxy?.model !== model) return undefined;
      const models = await untilStopped(read(signal), signal);
      if (!models) return undefined;
      const match = matchCodexSpeedCatalogModel(
        { models },
        proxy ? [model, resolveModelAlias(model)] : [model],
      );
      const support = codexModelContextWindowSupport(
        match.kind === 'match' ? match.model : undefined,
        proxy?.maxTokens,
      );
      return codexContextWindowThreadConfig(setting, support);
    },
  };
}
