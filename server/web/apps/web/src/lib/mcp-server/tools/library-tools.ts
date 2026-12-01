import type { ToolDefinition } from '../types';
import { libraryList } from './library/library-list';
import { libraryGet } from './library/library-get';
import { libraryCatalogSearch } from './library/library-catalog-search';
import { libraryItemCreate } from './library/library-item-create';
import { libraryItemUpdate } from './library/library-item-update';
import { libraryShareSet } from './library/library-share-set';
import { libraryItemRemove } from './library/library-item-remove';

// Library reads, writes and removal over the six existing kinds.
export const LIBRARY_TOOLS: readonly ToolDefinition[] = [
  libraryList,
  libraryGet,
  libraryCatalogSearch,
  libraryItemCreate,
  libraryItemUpdate,
  libraryShareSet,
  libraryItemRemove,
];
