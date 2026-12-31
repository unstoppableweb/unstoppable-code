import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
  pipelinePackageCacheSegments,
  type PipelinePackageManifestV1,
} from '@canopy/protocol/pipelines';
import {
  assertValidPipelinePackage,
  PipelinePackageInvalidError,
} from './package-contract';

const SENTINEL = '.pipeline-package-digest';
const STAGING_PREFIX = '.staging-';
const STALE_STAGING_MS = 24 * 60 * 60 * 1000;

async function exists(target: string): Promise<boolean> {
  try {
    await fs.access(target);
    return true;
  } catch {
    return false;
  }
}

async function sweepStaleStaging(packageRoot: string): Promise<void> {
  let names: string[];
  try {
    names = await fs.readdir(packageRoot);
  } catch {
    return;
  }
  const cutoff = Date.now() - STALE_STAGING_MS;
  for (const name of names) {
    if (!name.startsWith(STAGING_PREFIX)) continue;
    const staging = path.join(packageRoot, name);
    try {
      const stats = await fs.lstat(staging);
      if (stats.isDirectory() && stats.mtimeMs < cutoff)
        await fs.rm(staging, { recursive: true, force: true });
    } catch {}
  }
}

async function fsyncFile(filePath: string): Promise<void> {
  const handle = await fs.open(filePath, 'r+');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

class PackageDirectoryReader {
  private readonly folders = new Set<string>();

  constructor(private readonly root: string) {}

  async read(...segments: readonly string[]): Promise<Buffer> {
    let folder = this.root;
    await this.requireFolder(folder);
    for (const segment of segments.slice(0, -1)) {
      folder = path.join(folder, segment);
      await this.requireFolder(folder);
    }
    const file = path.join(this.root, ...segments);
    if (!(await fs.lstat(file)).isFile())
      throw new PipelinePackageInvalidError(
        'Workflow package entry is not a regular file',
      );
    const handle = await fs.open(
      file,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
    );
    try {
      return await handle.readFile();
    } finally {
      await handle.close();
    }
  }

  private async requireFolder(folder: string): Promise<void> {
    if (this.folders.has(folder)) return;
    if (!(await fs.lstat(folder)).isDirectory())
      throw new PipelinePackageInvalidError(
        'Workflow package folder is not a real folder',
      );
    this.folders.add(folder);
  }
}

async function validDestination(
  destination: string,
  digest: string,
): Promise<boolean> {
  try {
    return (
      (await new PackageDirectoryReader(destination).read(SENTINEL)).toString(
        'utf8',
      ) === digest
    );
  } catch {
    return false;
  }
}

const packageLeases = new Map<string, Set<symbol>>();
const packageQueues = new Map<string, Promise<void>>();

function packageDestination(packagesRoot: string, digest: string): string {
  return path.resolve(packagesRoot, ...pipelinePackageCacheSegments(digest));
}

async function withPackageQueue<T>(
  destination: string,
  operation: () => Promise<T>,
): Promise<T> {
  const previous = packageQueues.get(destination) ?? Promise.resolve();
  const run = previous.then(operation);
  const settled = run.then(
    () => undefined,
    () => undefined,
  );
  packageQueues.set(destination, settled);
  try {
    return await run;
  } finally {
    if (packageQueues.get(destination) === settled)
      packageQueues.delete(destination);
  }
}

export interface PipelinePackageLease {
  release(): void;
}

export function leasePipelinePackage(
  packagesRoot: string,
  digest: string,
): PipelinePackageLease {
  const destination = packageDestination(packagesRoot, digest);
  const token = Symbol(destination);
  const leases = packageLeases.get(destination) ?? new Set<symbol>();
  leases.add(token);
  packageLeases.set(destination, leases);
  return {
    release(): void {
      const current = packageLeases.get(destination);
      current?.delete(token);
      if (current?.size === 0) packageLeases.delete(destination);
    },
  };
}

export async function removePipelinePackageUnlessRetained(input: {
  destination: string;
  lease?: PipelinePackageLease;
  isRecorded(): Promise<boolean>;
}): Promise<boolean> {
  const destination = path.resolve(input.destination);
  input.lease?.release();
  const leased = (): boolean => (packageLeases.get(destination)?.size ?? 0) > 0;
  return withPackageQueue(destination, async () => {
    if (leased() || (await input.isRecorded())) return false;
    if (leased()) return false;
    await fs.rm(destination, { recursive: true, force: true });
    return true;
  });
}

export interface InstallPipelinePackageInput {
  packagesRoot: string;
  digest: string;
  manifest: PipelinePackageManifestV1;
  fetchBlob(sha256: string): Promise<Uint8Array>;
  beforeCommit?(): Promise<void>;
  onCreated?(destination: string): void;
}

export async function installPipelinePackageAtomically(
  input: InstallPipelinePackageInput,
): Promise<string> {
  assertValidPipelinePackage(input.manifest, input.digest);
  const destination = packageDestination(input.packagesRoot, input.digest);
  return withPackageQueue(destination, () =>
    installPackageDirectory(input, destination),
  );
}

async function installPackageDirectory(
  input: InstallPipelinePackageInput,
  destination: string,
): Promise<string> {
  const packageRoot = path.dirname(destination);
  if (await exists(destination)) {
    if (await verifyPackageDirectory(destination, input.digest)) {
      return destination;
    }
    await fs.rm(destination, { recursive: true, force: true });
  }
  await fs.mkdir(packageRoot, { recursive: true });
  await sweepStaleStaging(packageRoot);
  const staging = path.join(packageRoot, `${STAGING_PREFIX}${randomUUID()}`);
  await fs.mkdir(path.join(staging, 'blobs'), { recursive: true });
  try {
    const entriesByHash = new Map<string, number>();
    for (const resource of input.manifest.resources) {
      for (const tree of resource.trees) {
        for (const entry of tree.entries) {
          entriesByHash.set(entry.sha256, entry.size);
        }
      }
    }
    for (const [sha256, size] of Array.from(entriesByHash.entries())) {
      const bytes = await input.fetchBlob(sha256);
      if (bytes.byteLength !== size)
        throw new PipelinePackageInvalidError(
          `Pipeline package blob ${sha256} has the wrong size`,
        );
      if (createHash('sha256').update(bytes).digest('hex') !== sha256)
        throw new PipelinePackageInvalidError(
          `Pipeline package blob ${sha256} failed verification`,
        );
      const blobPath = path.join(staging, 'blobs', sha256);
      await fs.writeFile(blobPath, bytes, { flag: 'wx' });
      await fsyncFile(blobPath);
    }
    for (const resource of input.manifest.resources) {
      for (const tree of resource.trees) {
        const treeRoot = path.join(
          staging,
          'materialized',
          resource.id,
          tree.provider,
          tree.rootName,
        );
        for (const entry of tree.entries) {
          const destinationPath = path.join(treeRoot, ...entry.path.split('/'));
          await fs.mkdir(path.dirname(destinationPath), { recursive: true });
          await fs.copyFile(
            path.join(staging, 'blobs', entry.sha256),
            destinationPath,
          );
          await fs.chmod(
            destinationPath,
            entry.mode === 'execute' ? 0o700 : 0o600,
          );
        }
      }
    }
    const manifestPath = path.join(staging, 'manifest.json');
    await fs.writeFile(manifestPath, JSON.stringify(input.manifest), 'utf8');
    await fsyncFile(manifestPath);
    const sentinelPath = path.join(staging, SENTINEL);
    await fs.writeFile(sentinelPath, input.digest, 'utf8');
    await fsyncFile(sentinelPath);
    if (await exists(destination)) {
      if (await verifyPackageDirectory(destination, input.digest)) {
        return destination;
      }
      await fs.rm(destination, { recursive: true, force: true });
    }
    await input.beforeCommit?.();
    try {
      await fs.rename(staging, destination);
      input.onCreated?.(destination);
    } catch (error) {
      if (await verifyPackageDirectory(destination, input.digest)) {
        return destination;
      }
      throw error;
    }
    return destination;
  } finally {
    await fs.rm(staging, { recursive: true, force: true });
  }
}

export async function verifyCachedPipelinePackage(
  packagePath: string,
  digest: string,
): Promise<PipelinePackageManifestV1 | null> {
  return withPackageQueue(path.resolve(packagePath), () =>
    verifyPackageDirectory(packagePath, digest),
  );
}

async function verifyPackageDirectory(
  packagePath: string,
  digest: string,
): Promise<PipelinePackageManifestV1 | null> {
  if (!(await validDestination(packagePath, digest))) return null;
  try {
    const files = new PackageDirectoryReader(packagePath);
    const manifest: unknown = JSON.parse(
      (await files.read('manifest.json')).toString('utf8'),
    );
    assertValidPipelinePackage(manifest, digest);
    const verifiedHashes = new Set<string>();
    for (const resource of manifest.resources) {
      for (const tree of resource.trees) {
        for (const entry of tree.entries) {
          if (!verifiedHashes.has(entry.sha256)) {
            const blob = await files.read('blobs', entry.sha256);
            if (
              blob.byteLength !== entry.size ||
              createHash('sha256').update(blob).digest('hex') !== entry.sha256
            ) {
              return null;
            }
            verifiedHashes.add(entry.sha256);
          }
          const materialized = await files.read(
            'materialized',
            resource.id,
            tree.provider,
            tree.rootName,
            ...entry.path.split('/'),
          );
          if (
            materialized.byteLength !== entry.size ||
            createHash('sha256').update(materialized).digest('hex') !==
              entry.sha256
          ) {
            return null;
          }
        }
      }
    }
    return manifest;
  } catch {
    return null;
  }
}

export async function copyVerifiedPipelinePackage(input: {
  source: string;
  destination: string;
  digest: string;
  manifest: PipelinePackageManifestV1;
}): Promise<void> {
  const { source, destination, digest, manifest } = input;
  assertValidPipelinePackage(manifest, digest);
  await fs.mkdir(path.dirname(destination), { recursive: true });
  await fs.mkdir(destination);
  try {
    await withPackageQueue(path.resolve(source), async () => {
      const files = new PackageDirectoryReader(source);
      const blobs = new Map<string, Buffer>();
      await fs.mkdir(path.join(destination, 'blobs'));
      for (const resource of manifest.resources) {
        for (const tree of resource.trees) {
          const treeRoot = path.join(
            destination,
            'materialized',
            resource.id,
            tree.provider,
            tree.rootName,
          );
          for (const entry of tree.entries) {
            let bytes = blobs.get(entry.sha256);
            if (bytes === undefined) {
              bytes = await files.read('blobs', entry.sha256);
              if (
                createHash('sha256').update(bytes).digest('hex') !==
                entry.sha256
              )
                throw new PipelinePackageInvalidError(
                  'Workflow package file failed verification',
                );
              blobs.set(entry.sha256, bytes);
              await fs.writeFile(
                path.join(destination, 'blobs', entry.sha256),
                bytes,
                { flag: 'wx', mode: 0o600 },
              );
            }
            if (bytes.byteLength !== entry.size)
              throw new PipelinePackageInvalidError(
                'Workflow package file failed verification',
              );
            const target = path.join(treeRoot, ...entry.path.split('/'));
            await fs.mkdir(path.dirname(target), { recursive: true });
            const mode = entry.mode === 'execute' ? 0o700 : 0o600;
            await fs.writeFile(target, bytes, { flag: 'wx', mode });
            await fs.chmod(target, mode);
          }
        }
      }
    });
    await fs.writeFile(
      path.join(destination, 'manifest.json'),
      JSON.stringify(manifest),
      { encoding: 'utf8', flag: 'wx' },
    );
    await fs.writeFile(path.join(destination, SENTINEL), digest, {
      encoding: 'utf8',
      flag: 'wx',
    });
  } catch (error) {
    await fs.rm(destination, { recursive: true, force: true });
    throw error;
  }
}
