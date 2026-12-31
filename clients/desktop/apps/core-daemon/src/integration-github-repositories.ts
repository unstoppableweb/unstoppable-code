import { isSea } from 'node:sea';
import {
  ghChildEnvironment,
  locateBundledGh,
} from '@canopy/core-platform/bundled-gh';
import type { RuntimeModule } from '@canopy/core-runtime';
import type { GitHubCredentialSource } from '@canopy/core-runtime/node/git';
import {
  createCoreIntegrationGitHubRepositoriesModule,
  type GitHubCredentialDescription,
  type GitHubRepositorySnapshot,
} from '@canopy/core-runtime/node/github';
import type { VaultFamilyPresenceSource } from '@canopy/core-runtime/node/vault';
import type { CoreIntegrationGitHubRepositoryAccess } from '@canopy/protocol/canopy-core';
import {
  createGitHubCliTokenRun,
  type GitHubCliTokenRun,
} from './github-cli-credential';
import { authorizationFor } from './github-read-transport';

type GitHubListingSend = Parameters<
  typeof createCoreIntegrationGitHubRepositoriesModule
>[0]['send'];

export function createGitHubListingSend(send: typeof fetch): GitHubListingSend {
  return ({ url, material, signal }) =>
    send(url, {
      headers: {
        accept: 'application/vnd.github+json',
        'user-agent': 'core-daemon',
        authorization: authorizationFor(material),
      },
      signal,
    });
}

const GH_TOKEN_TTL_MS = 60_000;

export function cachedGitHubCliToken(
  run: GitHubCliTokenRun,
  signal?: AbortSignal,
): { read(): Promise<Uint8Array | null>; forget(): void } {
  let held: { material: Uint8Array; timer: NodeJS.Timeout } | undefined;
  let running: Promise<void> | undefined;
  const forget = (): void => {
    if (!held) return;
    clearTimeout(held.timer);
    held.material.fill(0);
    held = undefined;
  };
  signal?.addEventListener('abort', forget, { once: true });
  return {
    async read() {
      if (signal?.aborted) return null;
      if (!held) {
        running ??= run()
          .then((outcome) => {
            if (outcome.kind !== 'token') return;
            if (signal?.aborted) {
              outcome.material.fill(0);
              return;
            }
            forget();
            const timer = setTimeout(forget, GH_TOKEN_TTL_MS);
            timer.unref?.();
            held = { material: outcome.material, timer };
          })
          .catch(() => undefined)
          .finally(() => {
            running = undefined;
          });
        await running;
      }
      return held ? Uint8Array.from(held.material) : null;
    },
    forget,
  };
}

function repositoryRecord(
  access: CoreIntegrationGitHubRepositoryAccess,
): GitHubRepositorySnapshot['repositories'][number] {
  return {
    fullName: access.fullName,
    webUrl: access.htmlUrl,
    permissions: (['pull', 'push', 'admin'] as const).filter(
      (permission) => access.permissions[permission],
    ),
    updatedAt: access.updatedAt,
  };
}

export function createDaemonGitHubRepositoriesModule(options: {
  readonly pat: GitHubCredentialSource & VaultFamilyPresenceSource;
  readonly legacyGeneration: () => Promise<string | null>;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly log: (message: string) => void;
  readonly signal?: AbortSignal;
  readonly githubCliRun?: GitHubCliTokenRun;
  readonly fetch?: typeof fetch;
}): {
  readonly module: RuntimeModule;
  describe(): Promise<GitHubCredentialDescription>;
  listRepositories(signal: AbortSignal): Promise<GitHubRepositorySnapshot>;
  clearCaches(): void;
  shutdown(): void;
} {
  let located: { readonly path: string | null } | undefined;
  const ghToken = cachedGitHubCliToken(
    options.githubCliRun ??
      createGitHubCliTokenRun({
        ghPath: () =>
          (located ??= {
            path: locateBundledGh({
              isSea: isSea(),
              execPath: process.execPath,
              argv1: process.argv[1],
              platform: process.platform,
              arch: process.arch,
            }),
          }).path,
        env: ghChildEnvironment(options.environment),
        platform: process.platform,
      }),
    options.signal,
  );
  const withoutDesktopPat = async (): Promise<boolean> => {
    try {
      return (await options.legacyGeneration()) === null;
    } catch {
      return false;
    }
  };
  const composed = createCoreIntegrationGitHubRepositoriesModule({
    credentials: {
      pat: options.pat,
      githubCli: {
        token: async () =>
          (await withoutDesktopPat()) ? ghToken.read() : null,
        stillServes: withoutDesktopPat,
      },
    },
    log: options.log,
    send: createGitHubListingSend(options.fetch ?? fetch),
  });
  const legacy = async (): Promise<
    | { readonly ok: true; readonly generation: string | null }
    | { readonly ok: false }
  > => {
    try {
      return { ok: true, generation: await options.legacyGeneration() };
    } catch {
      return { ok: false };
    }
  };
  return {
    module: composed.module,
    async describe() {
      const [vault, desktop] = await Promise.all([
        options.pat.presence(),
        legacy(),
      ]);
      if (vault === 'stored' || (desktop.ok && desktop.generation !== null))
        return { tokenSource: 'pat', storedCredential: 'present' };
      const storedCredential: GitHubCredentialDescription['storedCredential'] =
        vault === 'unreadable'
          ? 'storage-unavailable'
          : desktop.ok
            ? 'absent'
            : 'unreadable';
      const token = desktop.ok ? await ghToken.read() : null;
      token?.fill(0);
      return { tokenSource: token ? 'gh-cli' : 'none', storedCredential };
    },
    async listRepositories(signal) {
      const snapshot = await composed.read(signal);
      return {
        snapshotId: snapshot.snapshotId,
        repositories: snapshot.access.map(repositoryRecord),
      };
    },
    clearCaches: () => {
      composed.clearCaches();
    },
    shutdown: () => {
      composed.shutdown();
      ghToken.forget();
    },
  };
}
