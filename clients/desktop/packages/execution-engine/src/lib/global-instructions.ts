import { ORCHESTRATOR_LABEL } from '@canopy/protocol';
import type {
  GlobalInstructionHarness,
  GlobalInstructionsSection,
  GlobalInstructionWorkspaceType,
  ScopedGlobalInstruction,
} from '../types/global-instructions';
import { normalizeGlobalInstructionsSection } from '../types/global-instructions';

export { normalizeGlobalInstructionsConfig } from '../types/global-instructions';

export interface GlobalInstructionContext {
  harness: GlobalInstructionHarness;
  model: string;
  workspaceType?: GlobalInstructionWorkspaceType;
}

export const USER_OVERALL_PREFERENCES_HEADER = '# User Overall Preferences';

export function scopedGlobalInstructionApplies(
  item: ScopedGlobalInstruction,
  context: GlobalInstructionContext,
): boolean {
  const hasScope =
    item.harnesses.length > 0 ||
    item.models.length > 0 ||
    item.workspaceTypes.length > 0;
  if (!hasScope) return true;
  if (item.harnesses.includes(context.harness)) return true;
  if (item.models.includes(context.model)) return true;
  if (
    context.workspaceType !== undefined &&
    item.workspaceTypes.includes(context.workspaceType)
  ) {
    return true;
  }
  return false;
}

export function resolveGlobalInstructions(
  section: GlobalInstructionsSection,
  context: GlobalInstructionContext,
): string {
  const parts: string[] = [];
  const overall = section.overall.trim();
  if (overall) parts.push(overall);
  for (const item of section.scoped) {
    const text = item.text.trim();
    if (!text) continue;
    if (!scopedGlobalInstructionApplies(item, context)) continue;
    if (item.mode === 'replace') return text;
    parts.push(text);
  }
  return parts.join('\n\n');
}

export function buildUserOverallPreferencesBlock(
  section: GlobalInstructionsSection,
  context: GlobalInstructionContext,
): string {
  const text = resolveGlobalInstructions(section, context);
  if (!text) return '';
  return `${USER_OVERALL_PREFERENCES_HEADER}\n\n${text}`;
}

export function buildPipelineGlobalInstructionsBlock(
  rawSectionJson: string | undefined,
  context: GlobalInstructionContext,
): string {
  if (!rawSectionJson) return '';
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawSectionJson);
  } catch {
    return '';
  }
  const section = normalizeGlobalInstructionsSection(parsed, {
    allowWorkspaceTypes: false,
  });
  return buildUserOverallPreferencesBlock(section, context);
}

export function appendUserOverallPreferencesBlock(
  base: string | undefined,
  block: string,
): string | undefined {
  if (!block) return base;
  const trimmedBase = base?.trim();
  return trimmedBase ? `${trimmedBase}\n\n${block}` : block;
}

export interface GlobalInstructionOverlapWarning {
  itemId: string;
  itemIndex: number;
  winnerId: string;
  winnerIndex: number;
  message: string;
}

interface ExpandedScope {
  matchesAll: boolean;
  harnesses: readonly GlobalInstructionHarness[];
  models: readonly string[];
  workspaceTypes: readonly GlobalInstructionWorkspaceType[];
}

function expandScope(
  item: ScopedGlobalInstruction,
  modelsByHarness: Partial<Record<GlobalInstructionHarness, readonly string[]>>,
): ExpandedScope {
  const models = [...item.models];
  for (const harness of item.harnesses) {
    for (const model of modelsByHarness[harness] ?? []) {
      if (!models.includes(model)) models.push(model);
    }
  }
  return {
    matchesAll:
      item.harnesses.length === 0 &&
      item.models.length === 0 &&
      item.workspaceTypes.length === 0,
    harnesses: item.harnesses,
    models,
    workspaceTypes: item.workspaceTypes,
  };
}

function intersect<T>(a: readonly T[], b: readonly T[]): T[] {
  return a.filter((value) => b.includes(value));
}

const WORKSPACE_TYPE_LABELS: Record<GlobalInstructionWorkspaceType, string> = {
  code: 'Code',
  cowork: 'Cowork',
  'app-advisor': ORCHESTRATOR_LABEL,
};

const HARNESS_LABELS: Record<GlobalInstructionHarness, string> = {
  claude: 'Claude',
  codex: 'Codex',
  ollama: 'Ollama',
  cursor: 'Cursor',
  copilot: 'GitHub Copilot',
  antigravity: 'Google',
  opencode: 'OpenCode',
};

function formatList(values: string[], max = 3): string {
  if (values.length <= max) return values.join(', ');
  return `${values.slice(0, max).join(', ')} +${values.length - max} more`;
}

function describeOverlap(
  a: ExpandedScope,
  b: ExpandedScope,
  workspaceTypeLabels: Record<GlobalInstructionWorkspaceType, string>,
): string | null {
  if (a.matchesAll && b.matchesAll) return 'both apply to all sessions';
  if (a.matchesAll || b.matchesAll) return 'one applies to all sessions';

  const parts: string[] = [];
  const sharedHarnesses = intersect(a.harnesses, b.harnesses);
  if (sharedHarnesses.length > 0) {
    parts.push(
      `harness: ${formatList(sharedHarnesses.map((h) => HARNESS_LABELS[h]))}`,
    );
  }
  const sharedModels = intersect(a.models, b.models);
  if (sharedModels.length > 0) {
    parts.push(`models: ${formatList(sharedModels)}`);
  }
  const sharedWorkspaceTypes = intersect(a.workspaceTypes, b.workspaceTypes);
  if (sharedWorkspaceTypes.length > 0) {
    parts.push(
      `project types: ${formatList(
        sharedWorkspaceTypes.map((w) => workspaceTypeLabels[w]),
      )}`,
    );
  }
  if (parts.length > 0) return parts.join('; ');

  const aHasModelScope = a.harnesses.length > 0 || a.models.length > 0;
  const bHasModelScope = b.harnesses.length > 0 || b.models.length > 0;
  if (
    (a.workspaceTypes.length > 0 && bHasModelScope) ||
    (b.workspaceTypes.length > 0 && aHasModelScope)
  ) {
    return 'a workspace-type selection on one overlaps the harness/model selection on the other';
  }
  return null;
}

export function computeGlobalInstructionOverlapWarnings(
  section: GlobalInstructionsSection,
  modelsByHarness: Partial<Record<GlobalInstructionHarness, readonly string[]>>,
  botsOn = false,
): GlobalInstructionOverlapWarning[] {
  const labels = botsOn
    ? { ...WORKSPACE_TYPE_LABELS, 'app-advisor': 'Bots' }
    : WORKSPACE_TYPE_LABELS;
  const overlapOf = (a: ExpandedScope, b: ExpandedScope): string | null =>
    describeOverlap(a, b, labels);
  const scopes = section.scoped.map((item) =>
    expandScope(item, modelsByHarness),
  );
  const effectiveItems = section.scoped.map(
    (item) => item.text.trim().length > 0,
  );
  const warnings: GlobalInstructionOverlapWarning[] = [];

  function hasEarlierEffectiveReplace(
    loserIndex: number,
    candidateWinnerIndex: number,
  ): boolean {
    for (let k = 0; k < candidateWinnerIndex; k += 1) {
      if (!effectiveItems[k]) continue;
      if (section.scoped[k].mode !== 'replace') continue;
      if (!overlapOf(scopes[k], scopes[loserIndex])) continue;
      if (!overlapOf(scopes[k], scopes[candidateWinnerIndex])) continue;
      return true;
    }
    return false;
  }

  for (let i = 0; i < section.scoped.length; i += 1) {
    if (!effectiveItems[i]) continue;
    for (let j = i + 1; j < section.scoped.length; j += 1) {
      if (!effectiveItems[j]) continue;
      const earlier = section.scoped[i];
      const later = section.scoped[j];
      if (earlier.mode !== 'replace' && later.mode !== 'replace') continue;

      const overlap = overlapOf(scopes[i], scopes[j]);
      if (!overlap) continue;

      if (earlier.mode === 'replace') {
        warnings.push({
          itemId: later.id,
          itemIndex: j,
          winnerId: earlier.id,
          winnerIndex: i,
          message:
            later.mode === 'replace'
              ? `Replace #${i + 1} takes priority over this Replace wherever both apply (${overlap}); this instruction will not be used there.`
              : `Replace #${i + 1} overrides this instruction wherever both apply (${overlap}).`,
        });
      } else {
        if (hasEarlierEffectiveReplace(i, j)) continue;
        warnings.push({
          itemId: earlier.id,
          itemIndex: i,
          winnerId: later.id,
          winnerIndex: j,
          message: `Replace #${j + 1} overrides this instruction wherever both apply (${overlap}).`,
        });
      }
    }
  }

  return warnings;
}
