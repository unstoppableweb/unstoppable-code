import { createRequire } from 'node:module';
import { join } from 'node:path';
import * as inputs from '@canopy/desktop-shared/lib/app-advisor-action-inputs';
import type * as Catalog from './action-catalog';

function mainModule(name: string): typeof inputs {
  if (name !== './app-advisor-action-inputs')
    throw new Error(`Unexpected action catalog import: ${name}`);
  return inputs;
}

function isFactory(
  value: unknown,
): value is (resolve: typeof mainModule) => unknown {
  return typeof value === 'function';
}

function hasValidRows(rows: readonly unknown[]): boolean {
  if (rows.length === 0) return false;
  for (const row of rows) {
    if (
      typeof row !== 'object' ||
      row === null ||
      !('type' in row) ||
      typeof row.type !== 'string' ||
      row.type.trim().length === 0
    )
      return false;
  }
  return true;
}

function isCatalog(value: unknown): value is typeof Catalog {
  return (
    typeof value === 'object' &&
    value !== null &&
    'APP_ADVISOR_ACTION_CATALOG' in value &&
    Array.isArray(value.APP_ADVISOR_ACTION_CATALOG) &&
    hasValidRows(value.APP_ADVISOR_ACTION_CATALOG) &&
    'searchAppAdvisorActions' in value &&
    typeof value.searchAppAdvisorActions === 'function'
  );
}

let loaded: typeof Catalog | undefined;

export function actionCatalog(): typeof Catalog {
  if (loaded) return loaded;
  const requireFile = createRequire(__filename);
  const file = join(__dirname, 'action-catalog');
  const path = requireFile.resolve(file);
  try {
    const entry: unknown = requireFile(path);
    const catalog: unknown = isFactory(entry) ? entry(mainModule) : entry;
    if (!isCatalog(catalog))
      throw new Error('Expected the action list and search function.');
    return (loaded = catalog);
  } catch (cause) {
    delete requireFile.cache[path];
    throw Object.assign(
      new Error(`Could not load the action catalog at ${path}`),
      { cause },
    );
  }
}
