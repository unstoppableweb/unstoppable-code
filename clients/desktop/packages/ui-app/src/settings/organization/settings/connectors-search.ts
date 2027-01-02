import type {
  OrganizationConnection,
  SharedConnectionCatalogEntry,
} from '@canopy/protocol/canopy-core';
import { searchFold } from './project-defaults-model';

function matchesAny(texts: readonly string[], query: string): boolean {
  const needle = searchFold(query.trim());
  if (needle === '') return true;
  return texts.some((text): boolean => searchFold(text).includes(needle));
}

export function matchesConnectionSearch(
  connection: OrganizationConnection,
  query: string,
): boolean {
  return matchesAny([connection.name, connection.serviceName], query);
}

export function matchesCatalogSearch(
  entry: SharedConnectionCatalogEntry,
  query: string,
): boolean {
  return matchesAny([entry.name], query);
}
