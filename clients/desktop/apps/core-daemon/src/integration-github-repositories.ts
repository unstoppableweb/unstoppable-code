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

/*
 * CAN-9912 L6 (Ruling 12:38, Ruling 13:12 / Mike 13:01:40Z):
 * `core.integration.github.repositories.read`, the listing behind
 * `github:list-user-repos` and Electron main's `core.integration.resource.list`
 * GitHub port. Its credential is the app's: the stored PAT, else, only while
 * the desktop holds no PAT, the `gh` sign-in's token, the vault being locked
 * or unavailable included; a PAT saved mid-flight refuses as stale. The token
 * `gh auth token` gives is kept in memory for a minute, as Electron main
 * kept it, and zeroed when it expires or the daemon stops. The same
 * PAT-then-gh path serves every caller the op's grant admits (Ruling 13:51);
 * the handler has no per-client gate.
 */

type GitHubListingSend = Parameters<
  typeof createCoreIntegrationGitHubRepositoriesModule
>[0]['send'];

/**
 * The listing's GitHub request, sent by the daemon as its GitHub read
 * transport sends a pull request read: the credential goes into this one
 * request's `authorization` header, read before `fetch` returns, and core
 * never builds the header (CAN-4109 credential boundary).
 */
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

/** How long a token `gh` gave is reused before `gh` is asked again. */
const GH_TOKEN_TTL_MS = 60_000;

/** The `gh` token as fresh copies, cached for a minute; `null` when none. */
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

/** A listed repository as the results-only GitHub handle reports it. */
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
  /** The vault's GitHub credential authority: the stored PAT, always first. */
  readonly pat: GitHubCredentialSource & VaultFamilyPresenceSource;
  /**
   * The desktop PAT's generation; `null` while the desktop holds no PAT. Any
   * other answer, or a failure to read it, keeps `gh` from running, as
   * Electron main reads as its PAT then.
   */
  readonly legacyGeneration: () => Promise<string | null>;
  /** The daemon's environment snapshot; `gh` gets only allowlisted keys. */
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly log: (message: string) => void;
  readonly signal?: AbortSignal;
  /** Test seams. */
  readonly githubCliRun?: GitHubCliTokenRun;
  readonly fetch?: typeof fetch;
}): {
  readonly module: RuntimeModule;
  /**
   * CAN-9907 L0: the credential's configured state for `core.integration.get`
   * and `list`, from the same order the listing uses (the stored PAT, else
   * the `gh` sign-in while the desktop holds no PAT). No material leaves it.
   */
  describe(): Promise<GitHubCredentialDescription>;
  /** The listing as the results-only handle's snapshot. */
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
      // A desktop PAT the vault copy has not caught up with is still a PAT.
      if (vault === 'stored' || (desktop.ok && desktop.generation !== null))
        return { tokenSource: 'pat', storedCredential: 'present' };
      const storedCredential: GitHubCredentialDescription['storedCredential'] =
        vault === 'unreadable'
          ? 'storage-unavailable'
          : desktop.ok
            ? 'absent'
            : 'unreadable';
      // `gh` serves only while the desktop holds no PAT, as the listing does.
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
