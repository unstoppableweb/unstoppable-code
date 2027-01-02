import {
  CODEX_ACCOUNT_MODELS_TIMEOUT_MS,
  listCodexAccountModels,
} from '../../codex-runtime/account-models';
import type { CodexSpawnProfileRequest } from '../../codex-runtime/profile';
import type { CodexRuntimeService } from '../../codex-runtime/runtime-service';

export interface DaemonCodexAccountModelsHost {
  readonly runtime: () => Pick<CodexRuntimeService, 'admin'>;
  readonly profile: () => Promise<CodexSpawnProfileRequest>;
}

export interface DaemonCodexAccountModels {
  bind(host: DaemonCodexAccountModelsHost): () => void;
  read(signal?: AbortSignal): Promise<ReadonlySet<string> | null>;
}

export function createDaemonCodexAccountModels(
  timeoutMs = CODEX_ACCOUNT_MODELS_TIMEOUT_MS,
): DaemonCodexAccountModels {
  let bound: DaemonCodexAccountModelsHost | undefined;
  return {
    bind: (host) => {
      bound = host;
      return (): void => {
        if (bound === host) bound = undefined;
      };
    },
    read: async (signal) => {
      const host = bound;
      if (!host) return null;
      const limit = AbortSignal.any([
        AbortSignal.timeout(timeoutMs),
        ...(signal ? [signal] : []),
      ]);
      const cut = new Promise<null>((resolve) => {
        if (limit.aborted) resolve(null);
        limit.addEventListener('abort', () => resolve(null), { once: true });
      });
      const listed = Promise.resolve()
        .then(async () =>
          listCodexAccountModels(host.runtime().admin(), await host.profile()),
        )
        .then(
          ({ ids }) => (ids.size > 0 ? ids : null),
          () => null,
        );
      return Promise.race([listed, cut]);
    },
  };
}
