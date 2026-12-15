import { isSea } from 'node:sea';
import {
  ghChildEnvironment,
  locateBundledGh,
  starGitHubRepositoryWithGh,
} from '@canopy/core-platform/bundled-gh';
import { defineRuntimeModule, type RuntimeModule } from '@canopy/core-runtime';
import {
  createSourceRepositoryStarHandler,
  type SourceRepositoryStarHost,
} from '@canopy/core-runtime/node/github';
import { CORE_INTEGRATION_INSTRUCTIONS } from '@canopy/protocol/canopy-core';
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
}): RuntimeModule {
  const host: SourceRepositoryStarHost = {
    sourceRepository: daemonSourceRepository(options.sourceRepositoryUrl),
    starRepository:
      options.starRepository ??
      ((target, { signal }) =>
        starGitHubRepositoryWithGh(target, {
          ghPath: locateBundledGh({
            isSea: isSea(),
            execPath: process.execPath,
            argv1: process.argv[1],
            platform: process.platform,
            arch: process.arch,
          }),
          env: ghChildEnvironment(options.environment),
          signal,
        })),
  };
  return defineRuntimeModule({
    name: 'core.integration.sourceRepository',
    plane: 'core',
    definitions: { queries: {}, instructions: DEFINITIONS, streams: {} },
    handlers: {
      queries: {},
      instructions: {
        'core.integration.sourceRepository.star':
          createSourceRepositoryStarHandler(host),
      },
      streams: {},
    },
  });
}
