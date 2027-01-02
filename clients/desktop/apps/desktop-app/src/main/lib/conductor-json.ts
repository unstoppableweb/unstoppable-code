import { join } from 'node:path';
import { CONDUCTOR_JSON_FILE_NAME } from '@canopy/protocol/canopy-json';
import { isRecord } from './type-guards';

export interface ConductorJsonScripts {
  setup?: string;
  launch?: string;
  teardown?: string;
}

export function getConductorJsonPath(repoPath: string): string {
  return join(repoPath, CONDUCTOR_JSON_FILE_NAME);
}

export function parseConductorJson(raw: string): ConductorJsonScripts | null {
  let parsed: unknown;

  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }

  if (!isRecord(parsed) || !isRecord(parsed.scripts)) {
    return null;
  }

  const mappedScripts: ConductorJsonScripts = {};
  const setup = normalizeConductorScriptValue(parsed.scripts.setup);
  const launch = normalizeConductorScriptValue(parsed.scripts.run);
  const teardown = normalizeConductorScriptValue(parsed.scripts.archive);

  if (setup) {
    mappedScripts.setup = setup;
  }
  if (launch) {
    mappedScripts.launch = launch;
  }
  if (teardown) {
    mappedScripts.teardown = teardown;
  }

  return hasConductorScripts(mappedScripts) ? mappedScripts : null;
}

function normalizeConductorScriptValue(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }

  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function hasConductorScripts(value: ConductorJsonScripts): boolean {
  return Boolean(value.setup || value.launch || value.teardown);
}
