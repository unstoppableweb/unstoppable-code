import { basename, dirname, join } from 'node:path';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import type { CanopyJsonSourcePort } from '@canopy/core-runtime/node/script/canopy-json-port';
import {
  resolveProjectScriptMap,
  resolveWorkspaceRepoScriptMap,
  resolveWorkspaceRootScriptMap,
  type ResolvedScriptMap,
  type ScriptSourceMap,
} from '@canopy/core-runtime/node/script/definitions';
import { isRecord } from '@canopy/core-runtime/node/type-guards';
import { readNodeW5File } from '@canopy/core-runtime/node/w5/file-store';
import { createW5RecordImageReaders } from '@canopy/core-runtime/node/w5/record-image-repositories';
import {
  isolatedDelegationSetupHint,
  type DelegationSetupScript,
} from '@canopy/core-runtime/node/chat/delegation/setup-hint';
import type { DaemonChildHarness } from './delegated-child-policy';
import { workspaceManifestType } from './workspace-manifest-type';
import {
  normalizeScriptSourceMap,
  readConductorScripts,
} from './worktree-activity';

export interface DaemonDelegatedSetupInput {
  readonly projectId: string;
  readonly parentCwd: string;
  readonly checkout: string;
  readonly harness: DaemonChildHarness;
}

export type DaemonDelegatedSetupHint = (
  input: DaemonDelegatedSetupInput,
) => Promise<string | undefined>;

function named(
  resolved: ResolvedScriptMap,
  names: readonly string[],
): DelegationSetupScript[] {
  return names.flatMap((name) => {
    const definition = resolved[name]?.definition;
    return definition?.command.trim() ? [{ name, definition }] : [];
  });
}

export function createDaemonDelegatedSetupHint(options: {
  readonly dataRoot: string;
  readonly canopyJson: Pick<CanopyJsonSourcePort, 'read' | 'repoEntry'>;
}): DaemonDelegatedSetupHint {
  const { canopyJson } = options;
  const manifests = createW5RecordImageReaders({
    root: () => join(options.dataRoot, 'workspaces'),
    store: { read: readNodeW5File },
  }).manifest();
  const fileOf = async (
    directory: string,
  ): Promise<Parameters<CanopyJsonSourcePort['repoEntry']>[0] | undefined> => {
    const verdict = await canopyJson.read(directory);
    return verdict.kind === 'valid' ? verdict.file : undefined;
  };
  const scriptsOf = async (
    directory: string,
  ): Promise<ScriptSourceMap | undefined> => (await fileOf(directory))?.scripts;
  const setupScripts = async ({
    projectId,
    parentCwd,
    checkout,
  }: DaemonDelegatedSetupInput): Promise<DelegationSetupScript[]> => {
    const read = await manifests.read(projectId);
    if (read.authority !== 'ok') return [];
    const { document } = read;
    const type = workspaceManifestType(document);
    const readConductor = (): ReturnType<typeof readConductorScripts> =>
      readConductorScripts(checkout);
    if (type === 'single-repo')
      return named(
        await resolveProjectScriptMap({
          repoScripts: await scriptsOf(checkout),
          localScripts: normalizeScriptSourceMap(document),
          readConductor,
        }),
        ['setup'],
      );
    if (type !== 'multi-repo') return [];
    const repos: readonly unknown[] = Array.isArray(document.repos)
      ? document.repos
      : [];
    const folder = dirname(parentCwd);
    const repo =
      basename(folder) === 'repos'
        ? repos.find(
            (each): each is Record<string, unknown> =>
              isRecord(each) && each.id === basename(parentCwd),
          )
        : undefined;
    if (repo) {
      const root = await fileOf(dirname(folder));
      return named(
        await resolveWorkspaceRepoScriptMap({
          repoScripts: await scriptsOf(checkout),
          workspaceManifestScripts:
            root && canopyJson.repoEntry(root, basename(parentCwd))?.scripts,
          localScripts: normalizeScriptSourceMap(repo),
          readConductor,
        }),
        ['setup'],
      );
    }
    return named(
      await resolveWorkspaceRootScriptMap({
        workspaceManifestScripts: await scriptsOf(checkout),
        localScripts: normalizeScriptSourceMap(document),
        readConductor,
      }),
      ['before-setup', 'after-setup'],
    );
  };
  return async (input) => {
    try {
      return isolatedDelegationSetupHint(
        await setupScripts(input),
        input.harness,
        hostOperatingSystem() === 'win32',
      );
    } catch {
      return undefined;
    }
  };
}
