import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { getBundledCodexBinaryPath } from '@canopy/execution-engine/pipelines/config-paths';
import type { LocalDelegationContext } from './local-runner';
import {
  DARWIN_DELEGATION_SHARED_TEMPORARY_ROOTS,
  delegationOutermostRoots,
  delegationToolchainReadRoots,
} from './command-environment';

export interface DelegatedCodexCommandEnvironment {
  readonly commandPath: string;
  readonly toolchainReadRoots: readonly string[];
  readonly temporaryDirectory: string;
}

export function delegationCodexConfigArgs(): string[] {
  return ['-c', 'features.hooks=false', '-c', 'features.apps=false'];
}

export async function delegatedCodexCommandEnvironment(
  commandPath: string,
  context: LocalDelegationContext,
  host: {
    readonly dataDirectories: readonly string[];
    readonly warn: (message: string, details: unknown) => void;
  },
): Promise<DelegatedCodexCommandEnvironment> {
  const platform = hostOperatingSystem();
  const created = await fs.mkdtemp(
    path.join(os.tmpdir(), 'delegated-runtime-'),
  );
  context.retain(() => fs.rm(created, { recursive: true, force: true }));
  const temporaryDirectory = await fs.realpath(created);
  const entries = commandPath
    .split(path.delimiter)
    .filter((entry) => path.isAbsolute(entry));
  const resolved = (
    await Promise.all(
      entries.map((entry) =>
        fs.realpath(entry).catch((): undefined => undefined),
      ),
    )
  ).filter((entry): entry is string => entry !== undefined);
  const sharedTemporaryPathEntries =
    platform === 'darwin'
      ? Array.from(
          new Set(
            resolved.filter((entry) =>
              DARWIN_DELEGATION_SHARED_TEMPORARY_ROOTS.includes(entry),
            ),
          ),
        )
      : [];
  if (sharedTemporaryPathEntries.length)
    host.warn(
      '[delegation] Command PATH includes a shared temporary directory. PATH alone does not authorize access to it; use a dedicated executable directory for tools there.',
      { resolvedPathEntries: sharedTemporaryPathEntries },
    );
  const home = await fs
    .realpath(os.homedir())
    .catch((): string => os.homedir());
  const { dataDirectories } = host;
  const excludedRoots = [
    ...dataDirectories,
    ...(await Promise.all(
      dataDirectories.map((directory) =>
        fs.realpath(directory).catch((): string => directory),
      ),
    )),
  ];
  const candidates = delegationToolchainReadRoots(resolved, {
    home,
    excludedRoots,
  });
  const granted = (
    await Promise.all(
      candidates.map(async (root) => {
        const relative = path.relative(home, root);
        const insideHome =
          relative !== '' &&
          !relative.startsWith('..') &&
          !path.isAbsolute(relative);
        const insideSharedTemporary =
          platform === 'darwin' &&
          DARWIN_DELEGATION_SHARED_TEMPORARY_ROOTS.some((shared) =>
            root.startsWith(`${shared}/`),
          );
        if (!insideHome && !insideSharedTemporary) return root;
        const real = await fs.realpath(root).catch((): undefined => undefined);
        return real === root ? root : undefined;
      }),
    )
  ).filter((root): root is string => root !== undefined);
  const program =
    platform === 'linux'
      ? await fs
          .realpath(getBundledCodexBinaryPath())
          .catch((): undefined => undefined)
      : undefined;
  return {
    commandPath,
    toolchainReadRoots: delegationOutermostRoots([
      ...granted,
      ...(program === undefined ? [] : [program]),
    ]),
    temporaryDirectory,
  };
}
