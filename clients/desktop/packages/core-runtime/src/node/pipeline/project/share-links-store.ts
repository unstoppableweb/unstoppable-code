import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  parseShareRemoteMetadata,
  type ShareRemoteMetadata,
} from '@canopy/protocol/sharing';
import type { PipelineInfo } from '@canopy/protocol/pipelines';
import {
  STORAGE_OWNERSHIP,
  StorageOutcomeUnknownError,
  assertAdmittedWriter,
  type StorageHostPlatform,
} from '../../../storage';
import { renameWithRetry } from '../store/atomic-install';

export const PROJECT_PIPELINE_SHARE_LINKS_WRITER_MODULE =
  'packages/core-runtime/src/node/pipeline/project/share-links-store.ts';

export interface ProjectPipelineShareLink {
  remote: ShareRemoteMetadata;
  rootIdentity: string;
  fileIdentity: string;
}

export interface ProjectPipelineShareLinksOptions {
  readonly dataRoot: string;
  readonly projectPipelinesDirCandidates: (root: string) => string[];
  readonly flushDirectorySync: (directory: string) => void;
  readonly platform?: StorageHostPlatform;
  readonly warn?: (message: string, error: unknown) => void;
}

export function projectPipelineShareLinksFilePath(dataRoot: string): string {
  return path.join(dataRoot, 'pipelines', '.project-share-links.json');
}

function projectPipelineShareLinkKey(filePath: string): string {
  return path.resolve(filePath);
}

function filesystemIdentity(filePath: string): string {
  const stats = fs.statSync(filePath);
  return `${stats.dev}:${stats.ino}:${stats.birthtimeMs}`;
}

function projectPipelineRoot(
  options: ProjectPipelineShareLinksOptions,
  filePath: string,
): string {
  const resolvedFilePath = path.resolve(filePath);
  let candidateRoot = path.dirname(resolvedFilePath);
  while (true) {
    if (
      options
        .projectPipelinesDirCandidates(candidateRoot)
        .some((pipelinesDir) => {
          const relative = path.relative(
            path.resolve(pipelinesDir),
            resolvedFilePath,
          );
          return (
            relative.length > 0 &&
            relative !== '..' &&
            !relative.startsWith(`..${path.sep}`) &&
            !path.isAbsolute(relative)
          );
        })
    ) {
      return candidateRoot;
    }
    const parent = path.dirname(candidateRoot);
    if (parent === candidateRoot) {
      throw new Error(
        'Project Pipeline is outside a project pipelines folder.',
      );
    }
    candidateRoot = parent;
  }
}

function parseProjectPipelineShareLink(
  value: unknown,
): ProjectPipelineShareLink | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const remote = parseShareRemoteMetadata(record.remote);
  if (
    !remote ||
    typeof record.rootIdentity !== 'string' ||
    record.rootIdentity.length === 0 ||
    typeof record.fileIdentity !== 'string' ||
    record.fileIdentity.length === 0
  ) {
    return undefined;
  }
  return {
    remote,
    rootIdentity: record.rootIdentity,
    fileIdentity: record.fileIdentity,
  };
}

function readProjectPipelineShareLinks(
  dataRoot: string,
): Record<string, ProjectPipelineShareLink> {
  try {
    const parsed: unknown = JSON.parse(
      fs.readFileSync(projectPipelineShareLinksFilePath(dataRoot), 'utf8'),
    );
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      throw new Error('Invalid project Pipeline share-link catalog.');
    }
    const links: Record<string, ProjectPipelineShareLink> = {};
    for (const [filePath, value] of Object.entries(parsed)) {
      const link = parseProjectPipelineShareLink(value);
      if (!link) {
        throw new Error('Invalid project Pipeline share-link catalog.');
      }
      links[projectPipelineShareLinkKey(filePath)] = link;
    }
    return links;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
}

function writeProjectPipelineShareLinks(
  options: ProjectPipelineShareLinksOptions,
  links: Record<string, ProjectPipelineShareLink>,
): void {
  assertAdmittedWriter(
    'pipeline_project_share_links',
    'daemon',
    PROJECT_PIPELINE_SHARE_LINKS_WRITER_MODULE,
    STORAGE_OWNERSHIP,
    options.platform,
  );
  const filePath = projectPipelineShareLinksFilePath(options.dataRoot);
  const folder = path.dirname(filePath);
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  const tempPath = path.join(
    folder,
    `.${path.basename(filePath)}.${process.pid}.${randomUUID()}.tmp`,
  );
  let installed = false;
  try {
    const fd = fs.openSync(tempPath, 'wx');
    try {
      fs.writeFileSync(fd, `${JSON.stringify(links, null, 2)}\n`, {
        encoding: 'utf8',
      });
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    renameWithRetry(tempPath, filePath);
    installed = true;
  } finally {
    if (!installed) {
      try {
        fs.unlinkSync(tempPath);
      } catch {}
    }
  }
  try {
    options.flushDirectorySync(folder);
  } catch (error) {
    options.warn?.(
      '[pipelines] Project share links installed, but their folder flush failed.',
      new StorageOutcomeUnknownError(
        'directory_flush',
        error,
        'pipeline_project_share_links',
      ),
    );
  }
}

export function setProjectPipelineShareLink(
  options: ProjectPipelineShareLinksOptions,
  filePath: string,
  remote: ShareRemoteMetadata,
): void {
  const links = readProjectPipelineShareLinks(options.dataRoot);
  const rootPath = projectPipelineRoot(options, filePath);
  links[projectPipelineShareLinkKey(filePath)] = {
    remote: { ...remote },
    rootIdentity: filesystemIdentity(rootPath),
    fileIdentity: filesystemIdentity(filePath),
  };
  writeProjectPipelineShareLinks(options, links);
}

export function attachProjectPipelineShareLinks(
  options: ProjectPipelineShareLinksOptions,
  pipelines: PipelineInfo[],
  projectRootPath: string,
  pruneMissing: boolean,
  existingFilePaths: readonly string[] = pipelines.flatMap((pipeline) =>
    pipeline.filePath ? [pipeline.filePath] : [],
  ),
): PipelineInfo[] {
  let links: Record<string, ProjectPipelineShareLink>;
  try {
    links = readProjectPipelineShareLinks(options.dataRoot);
  } catch {
    return pipelines;
  }
  let rootIdentity: string;
  try {
    rootIdentity = filesystemIdentity(projectRootPath);
  } catch {
    return pipelines;
  }
  let changed = false;
  const matchedKeys = new Set<string>();
  for (const filePath of existingFilePaths) {
    const key = projectPipelineShareLinkKey(filePath);
    let link: ProjectPipelineShareLink | undefined = links[key];
    if (link && link.rootIdentity !== rootIdentity) {
      delete links[key];
      link = undefined;
      changed = true;
    }
    let fileIdentity: string;
    try {
      fileIdentity = filesystemIdentity(filePath);
    } catch {
      continue;
    }
    if (!link) {
      const renamedMatches = Object.entries(links).filter(
        ([candidateKey, candidate]) =>
          !matchedKeys.has(candidateKey) &&
          candidate.rootIdentity === rootIdentity &&
          candidate.fileIdentity === fileIdentity,
      );
      if (renamedMatches.length === 1) {
        const [previousKey, renamedLink] = renamedMatches[0];
        delete links[previousKey];
        links[key] = renamedLink;
        link = renamedLink;
        changed = true;
      }
    } else if (link.fileIdentity !== fileIdentity) {
      link = { ...link, fileIdentity };
      links[key] = link;
      changed = true;
    }
    if (link) matchedKeys.add(key);
  }
  const hydrated = pipelines.map((pipeline) => {
    if (!pipeline.filePath) return pipeline;
    const key = projectPipelineShareLinkKey(pipeline.filePath);
    let link: ProjectPipelineShareLink | undefined = links[key];
    if (link && link.rootIdentity !== rootIdentity) {
      delete links[key];
      link = undefined;
      changed = true;
    }

    let fileIdentity: string;
    try {
      fileIdentity = filesystemIdentity(pipeline.filePath);
    } catch {
      return pipeline;
    }
    if (!link) {
      const renamedMatches = Object.entries(links).filter(
        ([candidateKey, candidate]) =>
          !matchedKeys.has(candidateKey) &&
          candidate.rootIdentity === rootIdentity &&
          candidate.fileIdentity === fileIdentity,
      );
      if (renamedMatches.length === 1) {
        const [previousKey, renamedLink] = renamedMatches[0];
        delete links[previousKey];
        links[key] = renamedLink;
        link = renamedLink;
        changed = true;
      }
    } else if (link.fileIdentity !== fileIdentity) {
      link = { ...link, fileIdentity };
      links[key] = link;
      changed = true;
    }
    if (!link) return pipeline;
    matchedKeys.add(key);
    return { ...pipeline, remote: { ...link.remote } };
  });

  if (pruneMissing) {
    for (const [key, link] of Object.entries(links)) {
      if (link.rootIdentity !== rootIdentity || matchedKeys.has(key)) continue;
      delete links[key];
      changed = true;
    }
  }
  if (changed) {
    try {
      writeProjectPipelineShareLinks(options, links);
    } catch {}
  }
  return hydrated;
}

export function attachProjectPipelineShareLinksReadOnly(
  options: ProjectPipelineShareLinksOptions,
  pipelines: PipelineInfo[],
  projectRootPath: string,
  existingFilePaths: readonly string[] = pipelines.flatMap((pipeline) =>
    pipeline.filePath ? [pipeline.filePath] : [],
  ),
  alternateProjectRootPath?: string,
): PipelineInfo[] {
  let links: Record<string, ProjectPipelineShareLink>;
  try {
    links = readProjectPipelineShareLinks(options.dataRoot);
  } catch {
    return pipelines;
  }
  let rootIdentity: string;
  try {
    rootIdentity = filesystemIdentity(projectRootPath);
  } catch {
    return pipelines;
  }

  const resolvedPrimaryRoot = path.resolve(projectRootPath);
  const resolvedAlternateRoot = alternateProjectRootPath
    ? path.resolve(alternateProjectRootPath)
    : undefined;

  const candidateKeysFor = (filePath: string): string[] => {
    const keys: string[] = [projectPipelineShareLinkKey(filePath)];
    if (
      resolvedAlternateRoot &&
      resolvedAlternateRoot !== resolvedPrimaryRoot
    ) {
      const resolvedFile = path.resolve(filePath);
      const rel = path.relative(resolvedPrimaryRoot, resolvedFile);
      if (
        rel &&
        rel !== '..' &&
        !rel.startsWith(`..${path.sep}`) &&
        !path.isAbsolute(rel)
      ) {
        const altKey = projectPipelineShareLinkKey(
          path.join(resolvedAlternateRoot, rel),
        );
        if (!keys.includes(altKey)) keys.push(altKey);
      }
    }
    return keys;
  };

  const allPaths = Array.from(
    new Set([
      ...existingFilePaths,
      ...pipelines.flatMap((pipeline) =>
        pipeline.filePath ? [pipeline.filePath] : [],
      ),
    ]),
  );

  const claimedLinkKeys = new Set<string>();
  const matchedByPath = new Map<string, ShareRemoteMetadata>();
  const unmatchedPaths: string[] = [];

  for (const filePath of allPaths) {
    let matchedKey: string | undefined;
    let matchedLink: ProjectPipelineShareLink | undefined;
    for (const key of candidateKeysFor(filePath)) {
      const candidate = links[key];
      if (
        candidate &&
        candidate.rootIdentity === rootIdentity &&
        !claimedLinkKeys.has(key)
      ) {
        matchedKey = key;
        matchedLink = candidate;
        break;
      }
    }
    if (matchedKey && matchedLink) {
      claimedLinkKeys.add(matchedKey);
      matchedByPath.set(filePath, { ...matchedLink.remote });
    } else {
      unmatchedPaths.push(filePath);
    }
  }

  const identityByUnmatchedPath = new Map<string, string>();
  const unmatchedPathCountByIdentity = new Map<string, number>();
  for (const filePath of unmatchedPaths) {
    try {
      const fileIdentity = filesystemIdentity(filePath);
      identityByUnmatchedPath.set(filePath, fileIdentity);
      unmatchedPathCountByIdentity.set(
        fileIdentity,
        (unmatchedPathCountByIdentity.get(fileIdentity) ?? 0) + 1,
      );
    } catch {}
  }

  for (const filePath of unmatchedPaths) {
    const fileIdentity = identityByUnmatchedPath.get(filePath);
    if (!fileIdentity) continue;
    if ((unmatchedPathCountByIdentity.get(fileIdentity) ?? 0) !== 1) continue;
    const renamedMatches = Object.entries(links).filter(
      ([candidateKey, candidate]) =>
        !claimedLinkKeys.has(candidateKey) &&
        candidate.rootIdentity === rootIdentity &&
        candidate.fileIdentity === fileIdentity,
    );
    if (renamedMatches.length === 1) {
      const [previousKey, renamedLink] = renamedMatches[0];
      claimedLinkKeys.add(previousKey);
      matchedByPath.set(filePath, { ...renamedLink.remote });
    }
  }

  return pipelines.map((pipeline) => {
    if (!pipeline.filePath) return pipeline;
    const remote = matchedByPath.get(pipeline.filePath);
    return remote ? { ...pipeline, remote } : pipeline;
  });
}

export function getProjectPipelineShareLink(
  options: ProjectPipelineShareLinksOptions,
  filePath: string,
  projectRootPath: string,
): ShareRemoteMetadata | undefined {
  try {
    const link = readProjectPipelineShareLinks(options.dataRoot)[
      projectPipelineShareLinkKey(filePath)
    ];
    if (!link || link.rootIdentity !== filesystemIdentity(projectRootPath))
      return undefined;
    return { ...link.remote };
  } catch {
    return undefined;
  }
}

export function clearProjectPipelineShareLinksByRemoteId(
  options: ProjectPipelineShareLinksOptions,
  remoteId: string,
): number {
  const links = readProjectPipelineShareLinks(options.dataRoot);
  let count = 0;
  for (const [filePath, link] of Object.entries(links)) {
    if (link.remote.remoteId !== remoteId) continue;
    delete links[filePath];
    count += 1;
  }
  if (count > 0) writeProjectPipelineShareLinks(options, links);
  return count;
}

export type ProjectPipelineShareLinkCatalogStatus =
  | 'ok'
  | 'missing'
  | 'damaged';

export function listProjectPipelineShareLinks(
  options: ProjectPipelineShareLinksOptions,
): {
  status: ProjectPipelineShareLinkCatalogStatus;
  links: { filePath: string; remote: ShareRemoteMetadata }[];
} {
  if (!fs.existsSync(projectPipelineShareLinksFilePath(options.dataRoot)))
    return { status: 'missing', links: [] };
  let links: Record<string, ProjectPipelineShareLink>;
  try {
    links = readProjectPipelineShareLinks(options.dataRoot);
  } catch {
    return { status: 'damaged', links: [] };
  }
  return {
    status: 'ok',
    links: Object.entries(links)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([filePath, link]) => ({ filePath, remote: { ...link.remote } })),
  };
}
