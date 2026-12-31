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

/*
 * The project workflow share-link catalog,
 * `<data>/pipelines/.project-share-links.json` (row
 * pipeline_project_share_links), and its reconcile against a discovered
 * project. Moved from Electron main's pipeline-service (CAN-9910 S1): the core
 * daemon is its only writer on macOS, Linux and Windows, and composes this
 * store with discovery (apps/core-daemon/src/pipeline-projects.ts). Electron
 * main never imports it; it reaches every read and write over
 * `core.pipeline.project.*`. The file keeps main's format byte for byte, so
 * no migration runs.
 */

export const PROJECT_PIPELINE_SHARE_LINKS_WRITER_MODULE =
  'packages/core-runtime/src/node/pipeline/project/share-links-store.ts';

export interface ProjectPipelineShareLink {
  remote: ShareRemoteMetadata;
  /** Filesystem identity of the checkout/worktree root. */
  rootIdentity: string;
  /** Filesystem identity used to follow a Pipeline when it is renamed. */
  fileIdentity: string;
}

export interface ProjectPipelineShareLinksOptions {
  /** The daemon's data root; never taken from a caller. */
  readonly dataRoot: string;
  /** The brand's project pipelines folders under a checkout root. */
  readonly projectPipelinesDirCandidates: (root: string) => string[];
  /** Flushes a folder so a rename in it persists. */
  readonly flushDirectorySync: (directory: string) => void;
  /** The host the write is decided for (row legacy platforms). */
  readonly platform?: StorageHostPlatform;
  /** Where a write whose folder flush failed is reported. */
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

/**
 * The catalog, or `{}` when the file is missing. Anything else that is not a
 * valid catalog throws, and every writer reads first, so an unreadable
 * catalog is never written over (CAN-7058).
 */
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
  // The catalog's own folder, created owner-only by its own writer, never
  // through the definitions store (CAN-7524).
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
      } catch {
        // The sibling may never have been created.
      }
    }
  }
  try {
    options.flushDirectorySync(folder);
  } catch (error) {
    // Installed; only its persistence across a crash is unknown.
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

/**
 * Persist the author-side cloud link for a read-only project definition.
 * Throws when the file is outside a project pipelines folder, cannot be
 * read, or the catalog is unreadable.
 */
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

/** Add persisted author-side links to project definitions during discovery. */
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
    // A damaged optional link catalog must not hide runnable project YAML.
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
      // Editors commonly replace a file atomically. The unchanged project
      // root plus exact logical path keeps the binding valid while refreshing
      // the identity used for a later rename.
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
    } catch {
      // Link reconciliation is best effort; discovery must still return the
      // runnable project definitions and any links already matched in memory.
    }
  }
  return hydrated;
}

/**
 * Read-only variant of {@link attachProjectPipelineShareLinks}: matches exact
 * logical paths first (preserving aliases and `/var` vs `/private/var` checkout
 * spellings), then uniquely matches unmatched file identities within the same
 * checkout identity so renames keep their binding without ever duplicating a
 * link onto a symlink alias or writing to disk.
 */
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

  // Pass 1: exact logical-path matches first so a symlink alias can never
  // steal a link owned by the canonical logical path.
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

  // Pass 2: uniquely match renamed files by file identity within the same
  // checkout identity, refusing ambiguous links or multiple aliases sharing
  // the same file identity.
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
    } catch {
      // Unreadable candidate stays unmatched.
    }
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

/**
 * Read the recorded author-side link for one project definition, without
 * reconciling the catalog. Only the exact path in the same project root
 * matches; rename migration and identity refresh stay with discovery, so a
 * single read can never move another file's link (CAN-10127). A damaged
 * catalog or an unreadable root reads as no link, as in discovery.
 */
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

/** Clear every project definition linked to a deleted cloud share. */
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

/** Every recorded link, for diagnostics; never writes. */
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
