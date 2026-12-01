/**
 * The Run script layout's model (CAN-7836 phase 05): a script step's `run`,
 * `shell` and `working_directory`, each written alone. Pure: no host, no
 * React.
 */

/**
 * A script step's fields, as the pipeline stores them (written by
 * `setScriptSetupField` on its own copy).
 */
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

/**
 * Why the executor would refuse this working directory, or null: it takes
 * only a relative path.
 */
export function scriptWorkingDirectoryProblem(text: string): string | null {
  // As the executor reads it, untrimmed. A drive-relative `C:foo` counts
  // too: it resolves against that drive's own current directory, outside
  // the checkout when the step runs from another drive.
  if (text.startsWith('/') || text.startsWith('\\') || /^[a-zA-Z]:/.test(text))
    return SCRIPT_SETUP_REFUSALS.absoluteDirectory;
  // And it must stay inside where the step runs: `a/../b` does, `../x`
  // doesn't. Read both as POSIX (a backslash is part of a name, so
  // `a\b/../..` climbs out) and as Windows reads it (a backslash
  // separates): the step may run on either, and must stay inside on both.
  const escapes = (separator: RegExp): boolean => {
    const resolved: string[] = [];
    for (const part of text.split(separator)) {
      if (part === '..') {
        if (resolved.pop() === undefined) return true;
      } else if (part !== '' && part !== '.') resolved.push(part);
    }
    // The executor counts a path whose first name starts with `..` as
    // outside (`..cache`), so Setup does too.
    return resolved[0]?.startsWith('..') === true;
  };
  return escapes(/\/+/) || escapes(/[\\/]+/)
    ? SCRIPT_SETUP_REFUSALS.outsideDirectory
    : null;
}

/**
 * The step with one script field changed. `run` stays set, even empty, so
 * the step stays a script; a blank shell or working directory is removed,
 * so the defaults apply.
 */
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
