import type {
  GuardedStorageNamespace,
  StorageWriterPrincipal,
} from '../../storage';

export interface W5StorageTarget {
  namespace: GuardedStorageNamespace;
  writer: StorageWriterPrincipal;
}
