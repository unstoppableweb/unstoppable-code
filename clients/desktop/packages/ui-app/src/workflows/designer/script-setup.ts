export interface ScriptSetupFields {
  run?: string;
  shell?: string;
  working_directory?: string;
}

export const SCRIPT_SETUP_REFUSALS = {
  absoluteDirectory:
    'The working directory is relative to where the step runs, like packages/core.',
  runEmpty: 'Enter the script the step runs.',
  outsideDirectory:
    'The working directory stays inside where the step runs, like packages/core.',
} as const;

export function scriptWorkingDirectoryProblem(text: string): string | null {
  if (text.startsWith('/') || text.startsWith('\\') || /^[a-zA-Z]:/.test(text))
    return SCRIPT_SETUP_REFUSALS.absoluteDirectory;
  const escapes = (separator: RegExp): boolean => {
    const resolved: string[] = [];
    for (const part of text.split(separator)) {
      if (part === '..') {
        if (resolved.pop() === undefined) return true;
      } else if (part !== '' && part !== '.') resolved.push(part);
    }
    return resolved[0]?.startsWith('..') === true;
  };
  return escapes(/\/+/) || escapes(/[\\/]+/)
    ? SCRIPT_SETUP_REFUSALS.outsideDirectory
    : null;
}

export function setScriptSetupField<T extends ScriptSetupFields>(
  step: T,
  key: keyof ScriptSetupFields,
  value: string | undefined,
): T {
  const next = { ...step };
  if (key === 'run') {
    next.run = value ?? '';
    return next;
  }
  if (value === undefined || value.trim() === '') delete next[key];
  else next[key] = value;
  return next;
}
