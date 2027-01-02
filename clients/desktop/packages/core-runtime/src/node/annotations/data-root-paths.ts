import type { BigIntStats } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, normalize, parse, sep } from 'node:path';
import type { PlatformOperatingSystem } from '../../platform/platform-services';
import type { StoredFileAnnotationDocument } from './document';
import type { AnnotationFileRoot } from './paths';

export function annotationDataRootPaths(
  dataRoot: string,
  platform: PlatformOperatingSystem,
): {
  project(path: string, directory?: boolean): Promise<string>;
  document(
    value: StoredFileAnnotationDocument,
  ): Promise<StoredFileAnnotationDocument>;
} {
  const identities = new Map<string, Promise<boolean>>();
  const identity = (path: string): Promise<BigIntStats> =>
    stat(path, { bigint: true });
  let root: Promise<BigIntStats> | undefined;
  async function sameDirectory(path: string): Promise<boolean> {
    try {
      root ??= identity(dataRoot);
      const [a, b] = await Promise.all([root, identity(path)]);
      if (!a.isDirectory() || !b.isDirectory()) return false;
      if (a.ino !== BigInt(0) && b.ino !== BigInt(0))
        return a.dev === b.dev && a.ino === b.ino;
      return (await realpath(path)) === (await realpath(dataRoot));
    } catch {
      return false;
    }
  }

  const normalizedRoot = normalize(dataRoot);
  const rootPrefix =
    normalizedRoot.endsWith(sep) &&
    normalizedRoot !== parse(normalizedRoot).root
      ? normalizedRoot.slice(0, -sep.length)
      : normalizedRoot;

  async function project(recorded: string, directory = false): Promise<string> {
    const segments =
      platform === 'win32' ? recorded.split(/[\\/]/) : recorded.split(sep);
    if (!isAbsolute(recorded) || segments.includes('..')) return recorded;
    const path = normalize(recorded);
    if (path === rootPrefix || path.startsWith(rootPrefix + sep)) return path;
    const parent = directory ? path : dirname(path);
    let prefix = parse(parent).root;
    for (const part of parent.slice(prefix.length).split(sep)) {
      if (!part) break;
      prefix = join(prefix, part);
      let match = identities.get(prefix);
      if (!match) {
        match = sameDirectory(prefix);
        identities.set(prefix, match);
      }
      if (await match) return join(rootPrefix, path.slice(prefix.length));
    }
    return recorded;
  }

  async function document(
    value: StoredFileAnnotationDocument,
  ): Promise<StoredFileAnnotationDocument> {
    return {
      ...value,
      filePath: await project(value.filePath),
      annotations: await Promise.all(
        value.annotations.map(async (note) => ({
          ...note,
          filePath: await project(note.filePath),
        })),
      ),
      commentThreads: await Promise.all(
        value.commentThreads.map(async (thread) => {
          const { anchor } = thread;
          return anchor.filePath === undefined
            ? thread
            : {
                ...thread,
                anchor: { ...anchor, filePath: await project(anchor.filePath) },
              };
        }),
      ),
    };
  }

  return { project, document };
}

export async function projectAnnotationRoots(
  roots: readonly AnnotationFileRoot[],
  dataRoot: string,
  platform: PlatformOperatingSystem,
): Promise<AnnotationFileRoot[]> {
  const paths = annotationDataRootPaths(dataRoot, platform);
  return Promise.all(
    roots.map(async (root) => ({
      id: root.id,
      absolutePath: await paths.project(root.absolutePath, true),
    })),
  );
}
