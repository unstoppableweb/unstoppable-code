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

export const CORE_INTEGRATION_SOURCE_REPOSITORY_STAR_OPERATIONS: readonly string[] =
  ['core.integration.sourceRepository.star'];

const DEFINITIONS = {
  'core.integration.sourceRepository.star':
    CORE_INTEGRATION_INSTRUCTIONS['core.integration.sourceRepository.star'],
};

export const CORE_INTEGRATION_GITHUB_CLI_STATUS_OPERATIONS: readonly string[] =
  ['core.integration.githubCli.status.read'];

const QUERY_DEFINITIONS = {
  'core.integration.githubCli.status.read':
    CORE_INTEGRATION_QUERIES['core.integration.githubCli.status.read'],
};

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

export function daemonSourceRepository(
  url: string | undefined,
): SourceRepositoryStarHost['sourceRepository'] {
  if (!url) return null;
  const parsed = parseGitHubRepositoryUrl(url);
  return parsed.ok ? { owner: parsed.owner, repo: parsed.repo } : null;
}

export function createDaemonSourceRepositoryStar(options: {
  readonly sourceRepositoryUrl: string | undefined;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly starRepository?: SourceRepositoryStarHost['starRepository'];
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
