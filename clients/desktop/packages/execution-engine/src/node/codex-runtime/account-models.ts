import { isRecord } from '@canopy/core-runtime/node/type-guards';
import { parseCodexSpeedCatalogModel } from '../../lib/codex-speed-availability';
import type { CodexSpeedCatalogModel } from '../../types/codex-speed-capabilities';
import type { CodexSpawnProfileRequest } from './profile';
import type { CodexRuntimeAdmin } from './runtime-service';

export const CODEX_ACCOUNT_MODELS_TIMEOUT_MS = 5_000;

const MAX_PAGES = 10;

export interface CodexAccountModels {
  models: CodexSpeedCatalogModel[];
  ids: Set<string>;
  eligibleIds: Set<string>;
  truncated: boolean;
}

export const noCodexAccountModels = (): CodexAccountModels => ({
  models: [],
  ids: new Set(),
  eligibleIds: new Set(),
  truncated: false,
});

export function collectCodexAccountModels(
  payload: unknown,
  result: CodexAccountModels,
): string | null {
  if (!isRecord(payload) || !Array.isArray(payload.data)) {
    throw new Error('Codex model/list returned an invalid payload');
  }
  for (const item of payload.data) {
    if (!isRecord(item)) continue;
    const visible = item.hidden !== true;
    for (const id of [item.model, item.id]) {
      if (typeof id !== 'string') continue;
      result.ids.add(id);
      if (visible) result.eligibleIds.add(id);
    }
    const model = parseCodexSpeedCatalogModel(item);
    if (model) result.models.push(model);
  }
  return typeof payload.nextCursor === 'string' && payload.nextCursor
    ? payload.nextCursor
    : null;
}

export async function listCodexAccountModels(
  admin: Pick<CodexRuntimeAdmin, 'request'>,
  profile?: CodexSpawnProfileRequest,
): Promise<CodexAccountModels> {
  const result = noCodexAccountModels();
  let cursor: string | null = null;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    cursor = collectCodexAccountModels(
      await admin.request(
        'model/list',
        { includeHidden: true, ...(cursor ? { cursor } : {}) },
        profile,
      ),
      result,
    );
    if (!cursor) break;
  }
  result.truncated = cursor !== null;
  return result;
}
