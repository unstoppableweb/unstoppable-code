import {
  isScriptDefinition,
  normalizeScriptInputMap,
  type ScriptInputMap,
  type ScriptOverrides,
} from '@canopy/protocol/scripts';

/**
 * The script map a `workspace.json` record stores, read exactly as the
 * desktop's settings reader does (apps/desktop-app main lib script-config.ts):
 * the `scripts` map first, then the legacy single-script fields where the map
 * leaves a lifecycle script unset. Kept in step with that reader by golden C.
 */
export interface LegacyScriptFields {
  scripts?: unknown;
  setupScript?: unknown;
  teardownScript?: unknown;
  runScript?: unknown;
  launchScript?: unknown;
}

export function normalizeLegacyScriptFields(
  raw: LegacyScriptFields,
): ScriptOverrides | undefined {
  const mergedScripts: ScriptInputMap = {};

  const embeddedScripts = normalizeRawScriptMap(raw.scripts);
  if (embeddedScripts) {
    for (const [scriptName, scriptValue] of Object.entries(embeddedScripts)) {
      mergedScripts[scriptName] = scriptValue;
    }
  }

  applyLegacyScriptField(mergedScripts, 'setup', raw.setupScript);
  applyLegacyScriptField(mergedScripts, 'teardown', raw.teardownScript);
  applyLegacyScriptField(mergedScripts, 'launch', raw.launchScript);
  if (mergedScripts.launch === undefined) {
    applyLegacyScriptField(mergedScripts, 'launch', raw.runScript);
  }

  return normalizeScriptInputMap(mergedScripts);
}

function normalizeRawScriptMap(value: unknown): ScriptOverrides | undefined {
  if (!isRecord(value)) {
    return undefined;
  }

  const rawScripts: ScriptInputMap = {};
  for (const [scriptName, scriptValue] of Object.entries(value)) {
    if (
      typeof scriptValue === 'string' ||
      isScriptDefinition(scriptValue) ||
      scriptValue === null ||
      scriptValue === undefined
    ) {
      rawScripts[scriptName] = scriptValue;
    }
  }

  return normalizeScriptInputMap(rawScripts);
}

function applyLegacyScriptField(
  target: ScriptInputMap,
  scriptName: string,
  rawValue: unknown,
): void {
  if (target[scriptName] !== undefined) {
    return;
  }

  if (
    typeof rawValue !== 'string' &&
    rawValue !== null &&
    rawValue !== undefined
  ) {
    return;
  }

  const normalizedValue = normalizeScriptValue(rawValue);
  if (normalizedValue !== undefined) {
    target[scriptName] = normalizedValue;
  }
}

function normalizeScriptValue(
  value: string | null | undefined,
): string | null | undefined {
  if (value === null) {
    return null;
  }
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
