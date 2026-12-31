import type {
  CommandShellDefinition,
  ScriptDefinition,
  ScriptDevServerOpenTarget,
  ScriptDevServerPattern,
  ScriptDevServerPatternEntry,
  ScriptDevServerPatternObject,
  ScriptInputMap,
  ScriptOverrides,
  ScriptValue,
} from '@canopy/desktop-shared/scripts';
import {
  isLifecycleScriptName,
  listRunnableScripts,
  MAX_SCRIPT_DEV_SERVER_LABEL_LENGTH,
  MAX_SCRIPT_DEV_SERVER_PATTERN_LENGTH,
  MAX_SCRIPT_DEV_SERVER_PATTERNS,
} from '@canopy/desktop-shared/scripts';

export interface EditableDevServerPattern {
  id: string;
  pattern: string;
  label: string;
  openTarget: ScriptDevServerOpenTarget;
  autoOpen?: boolean;
}

export interface EditableScript {
  command: string;
  interactive?: boolean;
  timeoutSeconds?: number | null;
  devServerPatterns?: EditableDevServerPattern[];
  shell?: CommandShellDefinition;
}

export type EditableScripts = Record<string, EditableScript>;

export function isRegexParseable(source: string): boolean {
  try {
    new RegExp(source);
    return true;
  } catch {
    return false;
  }
}

export function invalidDevServerPatternRowIds(
  patterns: readonly EditableDevServerPattern[] | undefined,
): string[] {
  const invalid: string[] = [];
  for (const row of patterns ?? []) {
    const trimmed = row.pattern.trim();
    if (trimmed.length === 0) continue;
    if (
      trimmed.length > MAX_SCRIPT_DEV_SERVER_PATTERN_LENGTH ||
      !isRegexParseable(trimmed) ||
      row.label.trim().length > MAX_SCRIPT_DEV_SERVER_LABEL_LENGTH
    ) {
      invalid.push(row.id);
    }
  }
  return invalid;
}

export function hasInvalidDevServerPatterns(scripts: EditableScripts): boolean {
  return Object.values(scripts).some(
    (script) =>
      invalidDevServerPatternRowIds(script.devServerPatterns).length > 0,
  );
}

export interface EditableCustomScript {
  name: string;
  command: string;
  timeoutSeconds?: number | null;
  devServerPatterns?: EditableDevServerPattern[];
  shell?: CommandShellDefinition;
  interactive?: boolean;
}

let devServerPatternIdCounter = 0;

function nextDevServerPatternId(): string {
  devServerPatternIdCounter += 1;
  return `devsrv-${devServerPatternIdCounter}`;
}

export function editableDevServerPatternsFromScriptValue(
  value: ScriptDevServerPattern | undefined,
): EditableDevServerPattern[] | undefined {
  if (value === undefined) {
    return undefined;
  }

  const entries: ScriptDevServerPatternEntry[] = Array.isArray(value)
    ? value
    : [value];
  if (entries.length === 0) {
    return undefined;
  }

  const editable: EditableDevServerPattern[] = [];
  for (const entry of entries) {
    if (typeof entry === 'string') {
      editable.push({
        id: nextDevServerPatternId(),
        pattern: entry,
        label: '',
        openTarget: 'in-app',
      });
      continue;
    }
    editable.push({
      id: nextDevServerPatternId(),
      pattern: entry.pattern,
      label: entry.label ?? '',
      openTarget: entry.openTarget === 'external' ? 'external' : 'in-app',
      ...(entry.autoOpen === true ? { autoOpen: true } : {}),
    });
  }
  return editable.length > 0 ? editable : undefined;
}

export function editableDevServerPatternsToScriptValue(
  patterns: EditableDevServerPattern[] | undefined,
): ScriptDevServerPattern | undefined {
  if (!patterns || patterns.length === 0) {
    return undefined;
  }
  const cleaned: ScriptDevServerPatternEntry[] = [];
  for (const entry of patterns) {
    if (cleaned.length >= MAX_SCRIPT_DEV_SERVER_PATTERNS) {
      break;
    }
    const pattern = entry.pattern.trim();
    if (pattern.length === 0) {
      continue;
    }
    const label = entry.label.trim();
    const isExternal = entry.openTarget === 'external';
    if (label.length === 0 && !isExternal && entry.autoOpen !== true) {
      cleaned.push(pattern);
      continue;
    }
    const object: ScriptDevServerPatternObject = { pattern };
    if (label.length > 0) {
      object.label = label;
    }
    if (isExternal) {
      object.openTarget = 'external';
    }
    if (entry.autoOpen === true) {
      object.autoOpen = true;
    }
    cleaned.push(object);
  }
  if (cleaned.length === 0) {
    return undefined;
  }
  if (cleaned.length === 1) {
    return cleaned[0];
  }
  return cleaned;
}

export function createEditableScripts(
  scripts: ScriptOverrides | undefined,
): EditableScripts {
  const editableScripts: EditableScripts = {};
  for (const runnableScript of listRunnableScripts(scripts)) {
    const entry: EditableScript = {
      command: runnableScript.command,
    };
    if (runnableScript.timeoutSeconds !== undefined) {
      entry.timeoutSeconds = runnableScript.timeoutSeconds;
    }
    if (runnableScript.devServerPattern !== undefined) {
      const editablePatterns = editableDevServerPatternsFromScriptValue(
        runnableScript.devServerPattern,
      );
      if (editablePatterns !== undefined) {
        entry.devServerPatterns = editablePatterns;
      }
    }
    if (runnableScript.shell !== undefined) {
      entry.shell = runnableScript.shell;
    }
    if (runnableScript.interactive === true) {
      entry.interactive = true;
    }
    editableScripts[runnableScript.name] = entry;
  }
  return editableScripts;
}

export function getEditableScriptValue(
  scripts: EditableScripts,
  scriptName: string,
): string {
  return scripts[scriptName]?.command ?? '';
}

export function getEditableScriptTimeoutSeconds(
  scripts: EditableScripts,
  scriptName: string,
): number | null | undefined {
  return scripts[scriptName]?.timeoutSeconds;
}

export function getEditableScriptDevServerPatterns(
  scripts: EditableScripts,
  scriptName: string,
): EditableDevServerPattern[] | undefined {
  return scripts[scriptName]?.devServerPatterns;
}

export function getEditableCustomScripts(
  scripts: EditableScripts,
): EditableCustomScript[] {
  return Object.entries(scripts)
    .filter(([scriptName, script]) => {
      return (
        !isLifecycleScriptName(scriptName) && script.command.trim().length > 0
      );
    })
    .sort((left, right) => left[0].localeCompare(right[0]))
    .map(([name, script]) => {
      const entry: EditableCustomScript = {
        name,
        command: script.command,
      };
      if (script.timeoutSeconds !== undefined) {
        entry.timeoutSeconds = script.timeoutSeconds;
      }
      if (script.devServerPatterns !== undefined) {
        entry.devServerPatterns = script.devServerPatterns;
      }
      if (script.shell !== undefined) {
        entry.shell = script.shell;
      }
      if (script.interactive === true) {
        entry.interactive = true;
      }
      return entry;
    });
}

export function setEditableScriptValue(
  scripts: EditableScripts,
  scriptName: string,
  command: string,
): EditableScripts {
  const nextScripts: EditableScripts = { ...scripts };

  if (command.trim().length === 0) {
    delete nextScripts[scriptName];
    return nextScripts;
  }

  const existing = nextScripts[scriptName];
  const nextEntry: EditableScript = { command };
  if (existing?.timeoutSeconds !== undefined) {
    nextEntry.timeoutSeconds = existing.timeoutSeconds;
  }
  if (existing?.devServerPatterns !== undefined) {
    nextEntry.devServerPatterns = existing.devServerPatterns;
  }
  if (existing?.shell !== undefined) {
    nextEntry.shell = existing.shell;
  }
  if (existing?.interactive === true) nextEntry.interactive = true;
  nextScripts[scriptName] = nextEntry;
  return nextScripts;
}

export function setEditableScriptTimeoutSeconds(
  scripts: EditableScripts,
  scriptName: string,
  timeoutSeconds: number | null | undefined,
): EditableScripts {
  const nextScripts: EditableScripts = { ...scripts };
  const existing = nextScripts[scriptName];
  const command = existing?.command ?? '';
  if (
    timeoutSeconds === undefined &&
    command.trim().length === 0 &&
    (existing?.devServerPatterns === undefined ||
      existing.devServerPatterns.length === 0) &&
    existing?.shell === undefined &&
    existing?.interactive !== true
  ) {
    delete nextScripts[scriptName];
    return nextScripts;
  }
  const nextEntry: EditableScript = { command };
  if (timeoutSeconds !== undefined) {
    nextEntry.timeoutSeconds = timeoutSeconds;
  }
  if (existing?.devServerPatterns !== undefined) {
    nextEntry.devServerPatterns = existing.devServerPatterns;
  }
  if (existing?.shell !== undefined) {
    nextEntry.shell = existing.shell;
  }
  if (existing?.interactive === true) nextEntry.interactive = true;
  nextScripts[scriptName] = nextEntry;
  return nextScripts;
}

export function setEditableScriptDevServerPatterns(
  scripts: EditableScripts,
  scriptName: string,
  devServerPatterns: EditableDevServerPattern[] | undefined,
): EditableScripts {
  const nextScripts: EditableScripts = { ...scripts };
  const existing = nextScripts[scriptName];
  const command = existing?.command ?? '';
  if (
    command.trim().length === 0 &&
    existing?.timeoutSeconds === undefined &&
    existing?.shell === undefined &&
    existing?.interactive !== true &&
    (devServerPatterns === undefined || devServerPatterns.length === 0)
  ) {
    delete nextScripts[scriptName];
    return nextScripts;
  }
  const nextEntry: EditableScript = { command };
  if (existing?.timeoutSeconds !== undefined) {
    nextEntry.timeoutSeconds = existing.timeoutSeconds;
  }
  if (devServerPatterns !== undefined) {
    nextEntry.devServerPatterns = devServerPatterns;
  }
  if (existing?.shell !== undefined) {
    nextEntry.shell = existing.shell;
  }
  if (existing?.interactive === true) nextEntry.interactive = true;
  nextScripts[scriptName] = nextEntry;
  return nextScripts;
}

export function getEditableScriptShell(
  scripts: EditableScripts,
  scriptName: string,
): CommandShellDefinition | undefined {
  return scripts[scriptName]?.shell;
}

export function getEditableScriptInteractive(
  scripts: EditableScripts,
  scriptName: string,
): boolean {
  return scripts[scriptName]?.interactive === true;
}

export function setEditableScriptInteractive(
  scripts: EditableScripts,
  scriptName: string,
  interactive: boolean,
): EditableScripts {
  const nextScripts: EditableScripts = { ...scripts };
  const existing = nextScripts[scriptName];
  const command = existing?.command ?? '';
  if (
    !interactive &&
    command.trim().length === 0 &&
    existing?.timeoutSeconds === undefined &&
    (existing?.devServerPatterns === undefined ||
      existing.devServerPatterns.length === 0) &&
    existing?.shell === undefined
  ) {
    delete nextScripts[scriptName];
    return nextScripts;
  }
  nextScripts[scriptName] = {
    ...existing,
    command,
    ...(interactive ? { interactive: true } : {}),
  };
  if (!interactive) delete nextScripts[scriptName]?.interactive;
  return nextScripts;
}

export function setEditableScriptShell(
  scripts: EditableScripts,
  scriptName: string,
  shell: CommandShellDefinition | undefined,
): EditableScripts {
  const nextScripts: EditableScripts = { ...scripts };
  const existing = nextScripts[scriptName];
  const command = existing?.command ?? '';
  if (
    command.trim().length === 0 &&
    existing?.timeoutSeconds === undefined &&
    (existing?.devServerPatterns === undefined ||
      existing.devServerPatterns.length === 0) &&
    shell === undefined &&
    existing?.interactive !== true
  ) {
    delete nextScripts[scriptName];
    return nextScripts;
  }
  const nextEntry: EditableScript = { command };
  if (existing?.timeoutSeconds !== undefined) {
    nextEntry.timeoutSeconds = existing.timeoutSeconds;
  }
  if (existing?.devServerPatterns !== undefined) {
    nextEntry.devServerPatterns = existing.devServerPatterns;
  }
  if (shell !== undefined) {
    nextEntry.shell = shell;
  }
  if (existing?.interactive === true) nextEntry.interactive = true;
  nextScripts[scriptName] = nextEntry;
  return nextScripts;
}

export function removeEditableScript(
  scripts: EditableScripts,
  scriptName: string,
): EditableScripts {
  const nextScripts: EditableScripts = { ...scripts };
  delete nextScripts[scriptName];
  return nextScripts;
}

export function editableScriptToScriptValue(
  script: EditableScript,
): ScriptValue {
  const devServerPattern = editableDevServerPatternsToScriptValue(
    script.devServerPatterns,
  );
  if (
    script.timeoutSeconds === undefined &&
    devServerPattern === undefined &&
    script.shell === undefined &&
    script.interactive !== true
  ) {
    return script.command;
  }
  const next: ScriptDefinition = {
    command: script.command,
  };
  if (script.interactive === true) next.interactive = true;
  if (script.timeoutSeconds !== undefined) {
    next.timeoutSeconds = script.timeoutSeconds;
  }
  if (devServerPattern !== undefined) {
    next.devServerPattern = devServerPattern;
  }
  if (script.shell !== undefined) {
    next.shell = script.shell;
  }
  return next;
}

export function toScriptInputMap(
  scripts: EditableScripts,
  rawOverrides?: ScriptOverrides,
): ScriptInputMap {
  const payload: ScriptInputMap = {};

  if (rawOverrides) {
    for (const [scriptName, value] of Object.entries(rawOverrides)) {
      if (value === null) {
        payload[scriptName] = null;
      }
    }
  }

  for (const [scriptName, script] of Object.entries(scripts)) {
    if (script.command.trim().length === 0) {
      continue;
    }
    const serializableScript =
      scriptName === 'teardown' ||
      scriptName === 'before-teardown' ||
      scriptName === 'after-teardown'
        ? { ...script, interactive: undefined }
        : script;
    payload[scriptName] = editableScriptToScriptValue(serializableScript);
  }

  return payload;
}

export function createEmptyEditableDevServerPattern(): EditableDevServerPattern {
  return {
    id: nextDevServerPatternId(),
    pattern: '',
    label: '',
    openTarget: 'in-app',
  };
}
