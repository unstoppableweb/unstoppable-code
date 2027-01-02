import { AsyncLocalStorage } from 'node:async_hooks';
import { observePluginCopyReferences } from '@canopy/execution-engine/node/plugins/plugin-copy-references';
import {
  createPluginCopyEvidenceReader,
  currentEvidenceStamp,
} from '@canopy/execution-engine/node/plugins/plugin-copy-provider-evidence';
export {
  isPluginCopyEvidenceRecord,
  isPluginCopyInstallMetadata,
} from '@canopy/execution-engine/node/plugins/plugin-copy-provider-evidence';
import {
  CodexNotInstalledError,
  probeCodexExecutableInstalled,
} from '../codex/codex-executable-availability';
import { getPluginCacheDir } from '../lib/paths';
import { safeReadJsonAsync } from '../lib/fs-utils';

export interface PluginCopySweepEvidence {
  codex: 'unread' | 'complete' | 'absent' | 'unknown';
  tainted: boolean;
  closed: boolean;
  readonly curatedCodex: {
    readonly marketplaceName: string;
    readonly manifestPath: string;
  };
}

export const pluginCopyProviderEvidence =
  new AsyncLocalStorage<PluginCopySweepEvidence>();

export function openPluginCopySweepEvidence(
  curatedCodex: PluginCopySweepEvidence['curatedCodex'],
): PluginCopySweepEvidence {
  return { codex: 'unread', tainted: false, closed: false, curatedCodex };
}

function openEvidence(): PluginCopySweepEvidence | undefined {
  const evidence = pluginCopyProviderEvidence.getStore();
  return evidence && !evidence.closed ? evidence : undefined;
}

export function taintPluginCopyEvidence(): void {
  const evidence = pluginCopyProviderEvidence.getStore();
  if (evidence) evidence.tainted = true;
}

export function admitsPluginCopySweep(): boolean {
  const evidence = openEvidence();
  return (
    evidence !== undefined &&
    !evidence.tainted &&
    (evidence.codex === 'complete' || evidence.codex === 'absent')
  );
}

const reader = createPluginCopyEvidenceReader(
  (value) => observePluginCopyReferences(value, getPluginCacheDir()),
  taintPluginCopyEvidence,
);
export const {
  readPluginCopyJson,
  readPluginCopyProviderFile,
  readClaudeMarketplaceRegistryEvidence,
} = reader;
const { judgesCodexListingComplete } = reader;

export async function readPluginCopyJsonWithRecovery<T>(
  file: string,
  accepts: (value: unknown) => value is T,
): Promise<T | null> {
  const evidence = await readPluginCopyJson(file, accepts);
  if (evidence.state === 'present') return evidence.value;
  return evidence.state === 'unknown' ? safeReadJsonAsync<T>(file) : null;
}

async function isCodexExecutableFreshlyAbsent(): Promise<boolean> {
  return !(await probeCodexExecutableInstalled().catch(() => true));
}

export async function reconfirmsPluginCopyProviderAbsence(): Promise<boolean> {
  const evidence = openEvidence();
  if (evidence?.codex !== 'absent') return true;
  if (await isCodexExecutableFreshlyAbsent()) return true;
  evidence.codex = 'unknown';
  return false;
}

export async function reconfirmsPluginCopyEvidence(
  stamps: ReadonlyMap<string, string>,
  unchanged: () => Promise<boolean>,
): Promise<boolean> {
  if (!admitsPluginCopySweep()) return false;
  const checks = [
    ...Array.from(
      stamps,
      async ([file, stamp]) => (await currentEvidenceStamp(file)) === stamp,
    ),
    unchanged(),
    reconfirmsPluginCopyProviderAbsence(),
  ].map((check) => check.catch(() => false));
  if ((await Promise.all(checks)).every(Boolean)) return true;
  taintPluginCopyEvidence();
  return false;
}

export async function readPluginCopyProviderEvidence<
  T extends { marketplaceLoadErrors: readonly unknown[] },
>(
  request: 'plugin/list' | 'plugin/installed',
  read: () => Promise<T>,
): Promise<T> {
  const evidence = openEvidence();
  let response: T;
  try {
    response = await read();
  } catch (error) {
    if (evidence && error instanceof CodexNotInstalledError) {
      if (!(await isCodexExecutableFreshlyAbsent())) evidence.codex = 'unknown';
      else if (evidence.codex === 'unread') evidence.codex = 'absent';
    } else if (evidence) evidence.codex = 'unknown';
    throw error;
  }
  observePluginCopyReferences(response, getPluginCacheDir());
  if (evidence && evidence.codex !== 'unknown') {
    if (
      !(await judgesCodexListingComplete(
        response,
        request,
        evidence.curatedCodex,
      ))
    )
      evidence.codex = 'unknown';
    else if (
      request === 'plugin/list' &&
      (evidence.codex === 'unread' || evidence.codex === 'absent')
    )
      evidence.codex = 'complete';
  }
  return response;
}
