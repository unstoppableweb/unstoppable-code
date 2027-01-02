import {
  listBuiltinActions,
  readBuiltinActionRawManifest,
  resolveAction,
} from '@canopy/execution-engine/node/pipelines/action-resolver';

export { installPackagedActionsDirResolver } from '@canopy/execution-engine/pipelines/config-paths';

export interface BuiltinActionSummary {
  name: string;
  description: string | null;
}

export interface BuiltinActionDefinitionResult {
  found: boolean;
  name?: string;
  uses?: string;
  description?: string;
  yaml?: string;
  error?: string;
  availableActions?: string[];
}

export function normalizeBuiltinActionName(rawName: string): string {
  return rawName
    .trim()
    .replace(/^builtin\//i, '')
    .trim();
}

export const BUILTIN_ACTIONS_NOT_LOADED =
  "The built-in actions couldn't be loaded.";

function loadBuiltinActionNames(): string[] | null {
  try {
    const names = listBuiltinActions();
    return names.length > 0 ? names : null;
  } catch {
    return null;
  }
}

function loadBuiltinActionDescription(name: string): string | null {
  try {
    const definition = resolveAction(`builtin/${name}`);
    return definition && (definition.description?.trim() ?? '');
  } catch {
    return null;
  }
}

export function loadBuiltinActionSummaries(): BuiltinActionSummary[] | null {
  return (
    loadBuiltinActionNames()?.map((name) => ({
      name,
      description: loadBuiltinActionDescription(name),
    })) ?? null
  );
}

export async function getBuiltinActionDefinition(
  rawName: string,
): Promise<BuiltinActionDefinitionResult> {
  const name = normalizeBuiltinActionName(rawName);
  if (!name) {
    return {
      found: false,
      error:
        'Provide a builtin action name, e.g. "agent-prompt" or "builtin/agent-prompt".',
    };
  }

  const available = loadBuiltinActionNames();
  if (!available) return { found: false, error: BUILTIN_ACTIONS_NOT_LOADED };
  if (!available.includes(name)) {
    return {
      found: false,
      error: `No bundled builtin action named "${name}".`,
      availableActions: available,
    };
  }

  const yaml = await readBuiltinActionRawManifest(name).catch(() => null);
  const description = loadBuiltinActionDescription(name);
  if (yaml === null || description === null) {
    return {
      found: false,
      error: `Could not read the definition for builtin action "${name}".`,
      availableActions: available,
    };
  }

  return {
    found: true,
    name,
    uses: `builtin/${name}`,
    description,
    yaml,
  };
}
