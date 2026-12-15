import { type BigIntStats, constants } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { installPathOf } from '../claude/claude-enabled-plugins';
import { pluginCopyPathIdentity } from './plugin-copy-references';

export type PluginCopyEvidence<T> =
  | { state: 'present'; value: T }
  | { state: 'absent' }
  | { state: 'unknown' };

export function isPluginCopyEvidenceRecord(
  value: unknown,
): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const PLUGIN_COPY_EVIDENCE_FILE_MAX_BYTES = 16 * 1024 * 1024;

export type PluginCopyEvidenceStamps = Map<string, string>;

const ABSENT_STAMP = 'absent';
// Never produced by a stat, so a file read twice differently or unreadably never matches.
const UNMATCHABLE_STAMP = 'unmatchable';

function isMissingEvidence(error: unknown): boolean {
  return isPluginCopyEvidenceRecord(error) && error.code === 'ENOENT';
}

function evidenceStamp(stat: BigIntStats): string {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

function recordEvidenceStamp(
  stamps: PluginCopyEvidenceStamps | undefined,
  file: string,
  stamp: string,
): void {
  if (!stamps) return;
  const previous = stamps.get(file);
  stamps.set(
    file,
    previous === undefined || previous === stamp ? stamp : UNMATCHABLE_STAMP,
  );
}

export async function currentEvidenceStamp(file: string): Promise<string> {
  try {
    return evidenceStamp(await stat(file, { bigint: true }));
  } catch (error) {
    if (isMissingEvidence(error)) return ABSENT_STAMP;
    throw error;
  }
}

export async function stampPluginCopyEvidencePath(
  file: string,
  stamps: PluginCopyEvidenceStamps,
): Promise<void> {
  recordEvidenceStamp(
    stamps,
    file,
    await currentEvidenceStamp(file).catch(() => UNMATCHABLE_STAMP),
  );
}

/** Read only bounded regular files without blocking the mutation queue on FIFOs. */
async function readBoundedEvidenceFile(
  file: string,
  stamps: PluginCopyEvidenceStamps | undefined,
): Promise<Buffer> {
  // On Windows a handle stat can differ from the path stat used for rechecks.
  if (stamps) await stampPluginCopyEvidencePath(file, stamps);
  const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > PLUGIN_COPY_EVIDENCE_FILE_MAX_BYTES)
      throw new Error(`Skipped a non-regular or oversized file: ${file}`);
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

export function isPluginCopyManifest(
  value: unknown,
): value is Record<string, unknown> & { plugins: unknown[] } {
  return isPluginCopyEvidenceRecord(value) && Array.isArray(value.plugins);
}

export function isPluginCopyInstallMetadata(value: unknown): boolean {
  return isPluginCopyEvidenceRecord(value) && typeof value.source === 'string';
}

/** A row whose copy cannot be located protects nothing, so it cannot prove absence.
 * Windows drive-relative paths count as absolute but name no copy the sweep can place. */
function isLocatablePath(value: unknown): boolean {
  return (
    typeof value === 'string' && pluginCopyPathIdentity(value) !== undefined
  );
}

interface ProviderListing {
  marketplaces: Array<{
    name: string;
    path: string | null;
    plugins: Array<{ name: string }>;
  }>;
}

function isProviderEnvelope(value: unknown): value is ProviderListing {
  return (
    isPluginCopyEvidenceRecord(value) &&
    Array.isArray(value.marketplaceLoadErrors) &&
    value.marketplaceLoadErrors.length === 0 &&
    Array.isArray(value.marketplaces) &&
    value.marketplaces.every(
      (entry: unknown) =>
        isPluginCopyEvidenceRecord(entry) &&
        typeof entry.name === 'string' &&
        (entry.path === null || isLocatablePath(entry.path)) &&
        Array.isArray(entry.plugins) &&
        entry.plugins.every(
          (plugin: unknown) =>
            isPluginCopyEvidenceRecord(plugin) &&
            typeof plugin.name === 'string' &&
            isProviderSource(plugin.source),
        ),
    )
  );
}

function isProviderSource(value: unknown): boolean {
  if (!isPluginCopyEvidenceRecord(value)) return false;
  switch (value.type) {
    case 'local':
      return isLocatablePath(value.path);
    case 'git':
      return typeof value.url === 'string';
    case 'npm':
      return typeof value.package === 'string';
    case 'remote':
      return true;
    default:
      return false;
  }
}

function isEmptyManifest(value: unknown): boolean {
  return isPluginCopyManifest(value) && value.plugins.length === 0;
}

interface PluginCopyEvidenceReader {
  readPluginCopyJson<T>(
    this: void,
    file: string,
    accepts: (value: unknown) => value is T,
    stamps?: PluginCopyEvidenceStamps,
  ): Promise<PluginCopyEvidence<T>>;
  readPluginCopyJson(
    this: void,
    file: string,
    accepts?: (value: unknown) => boolean,
    stamps?: PluginCopyEvidenceStamps,
  ): Promise<PluginCopyEvidence<unknown>>;
  readPluginCopyProviderFile(
    this: void,
    file: string,
    stamps?: PluginCopyEvidenceStamps,
  ): Promise<PluginCopyEvidence<unknown>>;
  readClaudeMarketplaceRegistryEvidence(
    this: void,
    file: string,
    stamps?: PluginCopyEvidenceStamps,
  ): Promise<PluginCopyEvidence<unknown[]>>;
  judgesCodexListingComplete(
    this: void,
    response: unknown,
    request: 'plugin/list' | 'plugin/installed',
    curatedCodex: { marketplaceName: string; manifestPath: string },
    stamps?: PluginCopyEvidenceStamps,
  ): Promise<boolean>;
}

/** Main observes all reads. A daemon sweep collects evidence only for this pass. */
export function createPluginCopyEvidenceReader(
  observe: (value: unknown) => void,
  taintPluginCopyEvidence: () => void,
): PluginCopyEvidenceReader {
  function readPluginCopyJson<T>(
    file: string,
    accepts: (value: unknown) => value is T,
    stamps?: PluginCopyEvidenceStamps,
  ): Promise<PluginCopyEvidence<T>>;
  function readPluginCopyJson(
    file: string,
    accepts?: (value: unknown) => boolean,
    stamps?: PluginCopyEvidenceStamps,
  ): Promise<PluginCopyEvidence<unknown>>;
  async function readPluginCopyJson(
    file: string,
    accepts: (value: unknown) => boolean = isPluginCopyEvidenceRecord,
    stamps?: PluginCopyEvidenceStamps,
  ): Promise<PluginCopyEvidence<unknown>> {
    try {
      const bytes = await readBoundedEvidenceFile(file, stamps);
      let text: string;
      try {
        // Keep BOMs for JSON.parse, matching legacy fs UTF-8 reads.
        text = new TextDecoder('utf-8', {
          fatal: true,
          ignoreBOM: true,
        }).decode(bytes);
      } catch {
        taintPluginCopyEvidence();
        text = bytes.toString('utf-8');
      }
      const value: unknown = JSON.parse(text);
      observe(value);
      if (accepts(value)) return { state: 'present', value };
    } catch (error) {
      if (isMissingEvidence(error)) {
        recordEvidenceStamp(stamps, file, ABSENT_STAMP);
        return { state: 'absent' };
      }
      recordEvidenceStamp(stamps, file, UNMATCHABLE_STAMP);
    }
    taintPluginCopyEvidence();
    return { state: 'unknown' };
  }

  function readPluginCopyProviderFile(
    file: string,
    stamps?: PluginCopyEvidenceStamps,
  ): Promise<PluginCopyEvidence<unknown>> {
    return readPluginCopyJson(
      file,
      (value) =>
        isPluginCopyEvidenceRecord(value) &&
        (basename(file) === 'installed_plugins.json'
          ? isPluginCopyEvidenceRecord(value.plugins) &&
            // Singleton records match claude-enabled-plugins' readers.
            Object.values(value.plugins).every((rows) =>
              (Array.isArray(rows) ? rows : [rows]).every(
                (row) =>
                  isPluginCopyEvidenceRecord(row) &&
                  isLocatablePath(installPathOf(row)),
              ),
            )
          : Object.values(value).every(
              (entry) =>
                isPluginCopyEvidenceRecord(entry) &&
                isPluginCopyEvidenceRecord(entry.source) &&
                isLocatablePath(entry.installLocation),
            )),
      stamps,
    );
  }

  // Recheck the registry and every named manifest, including new registrations.
  // A missing registered manifest leaves the evidence incomplete.
  async function readClaudeMarketplaceRegistryEvidence(
    file: string,
    stamps?: PluginCopyEvidenceStamps,
  ): Promise<PluginCopyEvidence<unknown[]>> {
    const registry = await readPluginCopyProviderFile(file, stamps);
    if (registry.state === 'absent') return registry;
    if (
      registry.state === 'unknown' ||
      !isPluginCopyEvidenceRecord(registry.value)
    ) {
      taintPluginCopyEvidence();
      return { state: 'unknown' };
    }
    const manifests = await Promise.all(
      Object.values(registry.value).map(
        (entry): Promise<PluginCopyEvidence<unknown>> =>
          isPluginCopyEvidenceRecord(entry) &&
          typeof entry.installLocation === 'string'
            ? readPluginCopyJson(
                join(
                  entry.installLocation,
                  '.claude-plugin',
                  'marketplace.json',
                ),
                isPluginCopyManifest,
                stamps,
              )
            : Promise.resolve({ state: 'unknown' }),
      ),
    );
    const documents: unknown[] = [registry.value];
    for (const manifest of manifests) {
      if (manifest.state !== 'present') {
        taintPluginCopyEvidence();
        return { state: 'unknown' };
      }
      documents.push(manifest.value);
    }
    return { state: 'present', value: documents };
  }

  // Codex can report unreadable manifests as empty. Verify empty listings
  // and every curated entry against disk. Installed-only replies lack this detail.
  async function judgesCodexListingComplete(
    response: unknown,
    request: 'plugin/list' | 'plugin/installed',
    curatedCodex: { marketplaceName: string; manifestPath: string },
    stamps?: PluginCopyEvidenceStamps,
  ): Promise<boolean> {
    if (!isProviderEnvelope(response)) return false;
    if (request === 'plugin/installed') return true;
    for (const marketplace of response.marketplaces) {
      if (marketplace.plugins.length > 0) continue;
      // An empty remote-only marketplace has no manifest to confirm it.
      if (marketplace.path === null) return false;
      const manifest = await readPluginCopyJson(
        marketplace.path,
        isEmptyManifest,
        stamps,
      );
      if (manifest.state !== 'present') return false;
    }
    const curated = response.marketplaces.find(
      (marketplace) => marketplace.name === curatedCodex.marketplaceName,
    );
    if (!curated) return true;
    const manifest = await readPluginCopyJson(
      curatedCodex.manifestPath,
      isPluginCopyManifest,
      stamps,
    );
    if (manifest.state !== 'present') return false;
    const listed = new Set(
      curated.plugins.map((plugin) => plugin.name.toLowerCase()),
    );
    return manifest.value.plugins.every(
      (entry) =>
        !isPluginCopyEvidenceRecord(entry) ||
        typeof entry.name !== 'string' ||
        !entry.name ||
        listed.has(entry.name.toLowerCase()),
    );
  }

  return {
    readPluginCopyJson,
    readPluginCopyProviderFile,
    readClaudeMarketplaceRegistryEvidence,
    judgesCodexListingComplete,
  };
}
