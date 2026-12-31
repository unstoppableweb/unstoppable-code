import { brandEnvCandidates } from '../brand/env';

export const BASE_BRANCH_MANAGED_ENV_KEYS = [
  ...brandEnvCandidates('BASE_BRANCH'),
  ...brandEnvCandidates('BASE_BRANCH_EXISTS_IN_REMOTE'),
  ...brandEnvCandidates('BASE_BRANCH_BY_REPO'),
  ...brandEnvCandidates('BASE_BRANCH_EXISTS_IN_REMOTE_BY_REPO'),
] as const;

export function serializeRepoMap(
  map: Record<string, string> | undefined | null,
): string | undefined {
  if (!map || Object.keys(map).length === 0) return undefined;
  return JSON.stringify(map);
}

export function parseRepoMap(
  raw: string | undefined | null,
): Record<string, string> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return {};
    }

    const record: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === 'string') {
        record[key] = value;
      }
    }

    return record;
  } catch {
    return {};
  }
}

export function stripBaseBranchEnv(
  env: Record<string, string | undefined>,
): Record<string, string | undefined> {
  const copy = { ...env };
  for (const key of BASE_BRANCH_MANAGED_ENV_KEYS) {
    delete copy[key];
  }
  return copy;
}
