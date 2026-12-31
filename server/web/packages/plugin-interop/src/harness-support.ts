import type { AgentExecutionHarness } from '@canopy/protocol/models';
import type {
  HarnessCompatibilityPart,
  ItemHarnessInstalls,
  ItemHarnessStandIn,
  PluginInfo,
  PluginProviderSupport,
} from '@canopy/protocol/plugins';
import type { PluginHookMember } from './types';
import type { HarnessCompatibility } from '@canopy/protocol/plugins';
import { opencodeSupportsCommandHook } from './opencode-support';
import {
  cursorPluginFacetSupport,
  type CursorLoadablePluginDetails,
} from './cursor-support';

export const PLUGIN_HARNESSES = [
  'claude',
  'codex',
  'cursor',
  'copilot',
  'opencode',
  'antigravity',
] as const satisfies readonly AgentExecutionHarness[];

export type PluginHarnessId = (typeof PLUGIN_HARNESSES)[number];

export const ALWAYS_OFFERED_PLUGIN_HARNESSES = [
  'claude',
  'codex',
] as const satisfies readonly PluginHarnessId[];

export interface PluginHarnessGates {
  cursor: boolean;
  copilot: boolean;
  opencode: boolean;
  antigravity: boolean;
}

export function offeredPluginHarnesses(
  gates: PluginHarnessGates,
): PluginHarnessId[] {
  return PLUGIN_HARNESSES.filter(
    (id) => id === 'claude' || id === 'codex' || gates[id],
  );
}

export function pluginHarnessLabel(id: PluginHarnessId): string {
  switch (id) {
    case 'claude':
      return 'Claude';
    case 'codex':
      return 'Codex';
    case 'cursor':
      return 'Cursor';
    case 'copilot':
      return 'Copilot';
    case 'opencode':
      return 'OpenCode';
    case 'antigravity':
      return 'Antigravity';
  }
}

export const ANTIGRAVITY_PLUGIN_HARNESS_NOTE = 'Labs: no hooks or agents';

export type PluginHarnessInstallation =
  | 'Installed'
  | 'Not installed'
  | 'Not supported'
  | 'Unknown until added';

export interface PluginHarnessRow {
  id: PluginHarnessId;
  name: string;
  installation: PluginHarnessInstallation;
  note?: string;
  failureDetail?: string;
}

type PluginHarnessFacetProvider = 'claude' | 'codex';

export interface PluginHarnessRowsInput {
  providerSupport: PluginProviderSupport;
  codexCompatDisabled?: boolean;
  opencodeCommandHooks?: boolean;
  facets: {
    claude?: {
      details?:
        | (CursorLoadablePluginDetails & {
            hooks?: readonly PluginHookMember[];
          })
        | null;
    };
    codex?: { details?: CursorLoadablePluginDetails | null };
  };
  installed: boolean | Partial<Record<PluginHarnessFacetProvider, boolean>>;
  harnesses: readonly PluginHarnessId[];
  harnessInstalls?: ItemHarnessInstalls;
}

const PART_NOUNS: Record<HarnessCompatibilityPart, string> = {
  skills: 'Skills',
  commands: 'Commands',
  agents: 'Agents',
  apps: 'Apps',
  hooks: 'Hooks',
  mods: 'Mods',
  mcpServers: 'MCP servers',
  lspServers: 'Language servers',
};

function leftOutNote(
  id: PluginHarnessId,
  leftOut: readonly HarnessCompatibilityPart[],
  standIn: ItemHarnessStandIn | undefined,
): string | undefined {
  const app = leftOut.includes('apps') ? standInNote(id, standIn) : undefined;
  const rest = partsNote(
    id,
    leftOut.filter((part) => part !== 'apps'),
  );
  const sentences = [app, rest].filter(
    (sentence): sentence is string => sentence !== undefined,
  );
  return sentences.length === 0 ? undefined : sentences.join(' ');
}

const CHATGPT_APP_ONLY = 'ChatGPT app only.';

function harnessProductName(id: PluginHarnessId): string {
  return id === 'claude' ? 'Claude Code' : pluginHarnessLabel(id);
}

function standInSentence(name: string, id: PluginHarnessId): string {
  return `Uses the ${name} MCP server in ${harnessProductName(id)}.`;
}

function standInNote(
  id: PluginHarnessId,
  standIn: ItemHarnessStandIn | undefined,
): string {
  return standIn === undefined
    ? CHATGPT_APP_ONLY
    : standInSentence(standIn.name, id);
}

function partsNote(
  id: PluginHarnessId,
  leftOut: readonly HarnessCompatibilityPart[],
): string | undefined {
  if (leftOut.length === 0) return undefined;
  const nouns = leftOut.map((part, index) =>
    index === 0 ? PART_NOUNS[part] : PART_NOUNS[part].toLowerCase(),
  );
  const list =
    nouns.length === 1
      ? nouns[0]
      : `${nouns.slice(0, -1).join(', ')} and ${nouns[nouns.length - 1]}`;
  return `${list} don't run in ${pluginHarnessLabel(id)}.`;
}

function withRecordedInstall(
  row: PluginHarnessRow,
  record: ItemHarnessInstalls | undefined,
): PluginHarnessRow {
  if (row.id === 'antigravity') return row;
  const state = record?.harnesses[row.id];
  if (state === undefined) return row;
  const standIn = record?.standIns?.[row.id];
  switch (state.status) {
    case 'installed': {
      const note = leftOutNote(row.id, state.leftOut ?? [], standIn);
      return {
        ...row,
        installation: 'Installed',
        ...(note !== undefined ? { note } : {}),
      };
    }
    case 'skipped':
      return { ...row, installation: 'Not supported', note: state.reason };
    case 'failed':
      if (state.outsideChange === 'changed')
        return { ...row, installation: 'Installed', note: state.reason };
      if (state.outsideChange === 'removed')
        return { ...row, note: state.reason };
      return { ...row, failureDetail: state.reason };
  }
}

function isInstalledFor(
  installed: PluginHarnessRowsInput['installed'],
  provider: PluginHarnessFacetProvider,
): boolean {
  if (typeof installed === 'boolean') return installed;
  return installed[provider] === true;
}

export function pluginHarnessRows(
  input: PluginHarnessRowsInput,
): PluginHarnessRow[] {
  const { providerSupport, codexCompatDisabled, facets, installed, harnesses } =
    input;
  const facetSupport = cursorPluginFacetSupport(facets);
  const row = (
    id: PluginHarnessId,
    supported: boolean,
    provider: PluginHarnessFacetProvider,
  ): PluginHarnessRow => ({
    id,
    name: pluginHarnessLabel(id),
    installation: !supported
      ? 'Not supported'
      : isInstalledFor(installed, provider)
        ? 'Installed'
        : 'Not installed',
  });
  return PLUGIN_HARNESSES.filter((id) => harnesses.includes(id)).map((id) =>
    id === 'codex' && codexCompatDisabled
      ? baseRow(id)
      : withRecordedInstall(baseRow(id), input.harnessInstalls),
  );
  function baseRow(id: PluginHarnessId): PluginHarnessRow {
    switch (id) {
      case 'claude':
        return row(id, providerSupport.claude !== 'none', 'claude');
      case 'codex':
        return row(
          id,
          providerSupport.codex !== 'none' && !codexCompatDisabled,
          'codex',
        );
      case 'cursor':
      case 'copilot':
        return row(id, facetSupport.supported, facetSupport.provider);
      case 'antigravity': {
        const projected = row(
          id,
          facetSupport.supported,
          facetSupport.provider,
        );
        return projected.installation === 'Not supported'
          ? projected
          : { ...projected, note: ANTIGRAVITY_PLUGIN_HARNESS_NOTE };
      }
      case 'opencode':
        return row(
          id,
          facetSupport.supported ||
            (input.opencodeCommandHooks !== false &&
              (facets.claude?.details?.hooks?.some(
                opencodeSupportsCommandHook,
              ) ??
                false)),
          facetSupport.provider,
        );
    }
  }
}

export function pluginInfoHarnessRows(
  plugin: Pick<
    PluginInfo,
    | 'providerSupport'
    | 'codexCompatDisabled'
    | 'facets'
    | 'globalInstallStatus'
    | 'harnessInstalls'
  >,
  harnesses: readonly PluginHarnessId[],
  showHarnessInstalls: boolean,
  installedWhenUnknown = true,
  unread = false,
  known?: HarnessCompatibility,
): PluginHarnessRow[] {
  const rows = pluginHarnessRows({
    harnesses,
    ...(showHarnessInstalls && plugin.harnessInstalls
      ? { harnessInstalls: plugin.harnessInstalls }
      : {}),
    providerSupport: plugin.providerSupport,
    codexCompatDisabled: plugin.codexCompatDisabled,
    facets: plugin.facets,
    installed: plugin.globalInstallStatus
      ? {
          claude: plugin.globalInstallStatus.claude?.installed ?? false,
          codex: plugin.globalInstallStatus.codex?.installed ?? false,
        }
      : installedWhenUnknown,
  });
  return unread
    ? rows.map((row) =>
        row.installation === 'Not supported' &&
        !Object.entries(known?.harnesses ?? {}).some(
          ([id, result]) => id === row.id && result !== undefined,
        )
          ? { ...row, installation: 'Unknown until added' }
          : row,
      )
    : rows;
}
