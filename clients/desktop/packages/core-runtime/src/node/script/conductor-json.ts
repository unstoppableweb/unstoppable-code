import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ConductorScripts, ConductorScriptsReader } from './definitions';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isMissingFileError(error: unknown): boolean {
  return isRecord(error) && error.code === 'ENOENT';
}

function nonEmptyScript(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** `conductor.json` as the desktop maps it: `run` is `launch`, `archive` is `teardown`. */
function parseConductorJson(raw: string): ConductorScripts | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || !isRecord(parsed.scripts)) return null;
  const scripts: ConductorScripts = {};
  const setup = nonEmptyScript(parsed.scripts.setup);
  const launch = nonEmptyScript(parsed.scripts.run);
  const teardown = nonEmptyScript(parsed.scripts.archive);
  if (setup) scripts.setup = setup;
  if (launch) scripts.launch = launch;
  if (teardown) scripts.teardown = teardown;
  return setup || launch || teardown ? scripts : null;
}

export function conductorReader(dirPath: string): ConductorScriptsReader {
  return async () => {
    try {
      return parseConductorJson(
        await readFile(join(dirPath, 'conductor.json'), 'utf8'),
      );
    } catch (error) {
      if (isMissingFileError(error)) return null;
      throw error;
    }
  };
}
