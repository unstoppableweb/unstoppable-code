import { isAbsolute } from 'node:path';
import { isSea } from 'node:sea';
import {
  ghChildEnvironment,
  locateBundledGh,
  readGitHubCliStatusWithGh,
  starGitHubRepositoryWithGh,
} from '@canopy/core-platform/bundled-gh';
import { defineRuntimeModule, type RuntimeModule } from '@canopy/core-runtime';
import {
  createGitHubCliStatusReadHandler,
  createSourceRepositoryStarHandler,
  type GitHubCliStatusReadHost,
  type SourceRepositoryStarHost,
} from '@canopy/core-runtime/node/github';
import {
  CORE_INTEGRATION_INSTRUCTIONS,
  CORE_INTEGRATION_QUERIES,
  GITHUB_CLI_CONFIG_DIRECTORY_MAX_LENGTH,
  GITHUB_CLI_GITHUB_COM_TOKEN_VARIABLES,
  type CoreIntegrationGitHubCliStatusReadParams,
} from '@canopy/protocol/canopy-core';
import { parseGitHubRepositoryUrl } from '@canopy/protocol/settings/github-repository-url';

/*
 * CAN-9907 L0-1: the daemon serves `core.integration.sourceRepository.star`.
 * It stars the build brand's own github.com repository with the bundled `gh`
 * under the user's own `gh` login. It reads no Canopy credential and writes
 * no Canopy state; the repository is fixed at build time, never the caller's.
 */

export const CORE_INTEGRATION_SOURCE_REPOSITORY_STAR_OPERATIONS: readonly string[] =
  ['core.integration.sourceRepository.star'];

const DEFINITIONS = {
  'core.integration.sourceRepository.star':
    CORE_INTEGRATION_INSTRUCTIONS['core.integration.sourceRepository.star'],
};

/*
 * CAN-9912 L6: the daemon also serves `core.integration.githubCli.status.read`
 * for `settings:github-cli-status`, with the same bundled `gh`. It reads no
 * Canopy credential, writes nothing and returns no raw token source.
 */
export const CORE_INTEGRATION_GITHUB_CLI_STATUS_OPERATIONS: readonly string[] =
  ['core.integration.githubCli.status.read'];

const QUERY_DEFINITIONS = {
  'core.integration.githubCli.status.read':
    CORE_INTEGRATION_QUERIES['core.integration.githubCli.status.read'],
};

/**
 * The status run's environment: the launch allowlist plus only what the
 * desktop handed over for this call, its github.com token variables and its
 * GH_CONFIG_DIR (Audit #434: this read only, never the star). The daemon's
 * own launch environment carries none of them. No GH_HOST or proxy variable.
 * A config directory that is not absolute here is left out, so gh reads its
 * default profile. Nothing is kept after the run.
 */
export function githubCliStatusEnvironment(
  environment: Readonly<Record<string, string | undefined>>,
  handoff: Pick<
    CoreIntegrationGitHubCliStatusReadParams,
    'environmentTokens' | 'configDirectory'
  >,
): Record<string, string> {
  const env = ghChildEnvironment(environment);
  for (const key of GITHUB_CLI_GITHUB_COM_TOKEN_VARIABLES) {
    const value = handoff.environmentTokens?.[key];
    if (value !== undefined && value !== '') env[key] = value;
  }
  const configDirectory = handoff.configDirectory;
  if (
    configDirectory !== undefined &&
    configDirectory.length <= GITHUB_CLI_CONFIG_DIRECTORY_MAX_LENGTH &&
    !configDirectory.includes('\0') &&
    isAbsolute(configDirectory)
  )
    env.GH_CONFIG_DIR = configDirectory;
  return env;
}

/** The github.com repository a build's source URL names, else `null`. */
export function daemonSourceRepository(
  url: string | undefined,
): SourceRepositoryStarHost['sourceRepository'] {
  if (!url) return null;
  const parsed = parseGitHubRepositoryUrl(url);
  return parsed.ok ? { owner: parsed.owner, repo: parsed.repo } : null;
}

export function createDaemonSourceRepositoryStar(options: {
  /** The build brand's `web.marketing.sourceRepository.url`, if any. */
  readonly sourceRepositoryUrl: string | undefined;
  /**
   * The daemon's own environment snapshot. `gh` gets only its launch
   * allowlist keys (`ghChildEnvironment`), even when the daemon was started
   * with a full shell, so it uses its stored login in its default config
   * directory: no GH_TOKEN, GH_CONFIG_DIR or proxy variables (owner ruling).
   */
  readonly environment: Readonly<Record<string, string | undefined>>;
  /** Test seam for the `gh` request. */
  readonly starRepository?: SourceRepositoryStarHost['starRepository'];
  /** Test seam for the `gh auth status --json hosts` run. */
  readonly readGitHubCliStatus?: GitHubCliStatusReadHost['runGitHubCliStatus'];
}): RuntimeModule {
  const locateGh = (): string | null =>
    locateBundledGh({
      isSea: isSea(),
      execPath: process.execPath,
      argv1: process.argv[1],
      platform: process.platform,
      arch: process.arch,
    });
  const runGitHubCliStatus: GitHubCliStatusReadHost['runGitHubCliStatus'] =
    options.readGitHubCliStatus ??
    (({ signal, environmentTokens, configDirectory }) =>
      readGitHubCliStatusWithGh({
        ghPath: locateGh(),
        env: githubCliStatusEnvironment(options.environment, {
          environmentTokens,
          configDirectory,
        }),
        signal,
      }));
  const host: SourceRepositoryStarHost = {
    sourceRepository: daemonSourceRepository(options.sourceRepositoryUrl),
    starRepository:
      options.starRepository ??
      ((target, { signal }) =>
        starGitHubRepositoryWithGh(target, {
          ghPath: locateGh(),
          env: ghChildEnvironment(options.environment),
          signal,
        })),
  };
  return defineRuntimeModule({
    name: 'core.integration.sourceRepository',
    plane: 'core',
    definitions: {
      queries: QUERY_DEFINITIONS,
      instructions: DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {
        'core.integration.githubCli.status.read':
          createGitHubCliStatusReadHandler({ runGitHubCliStatus }),
      },
      instructions: {
        'core.integration.sourceRepository.star':
          createSourceRepositoryStarHandler(host),
      },
      streams: {},
    },
  });
}
