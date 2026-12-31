import {
  clearCodexAccountModels,
  setCodexAccountModels,
} from '@canopy/desktop-shared/types';
import type { CodexSpeedCatalog } from '@canopy/execution-engine/types/codex-speed-capabilities';
import { subscribeCodexSpeedCatalog } from './codex-account-models';

export function applyCodexAccountModelCatalog(
  catalog: CodexSpeedCatalog,
): void {
  if (catalog.status === 'ready' && !catalog.truncated) {
    setCodexAccountModels(catalog.models);
  } else {
    clearCodexAccountModels();
  }
}

let disposeRegistrySync: (() => void) | null = null;

export function registerCodexAccountModelRegistrySync(): void {
  disposeRegistrySync?.();
  disposeRegistrySync = subscribeCodexSpeedCatalog(
    applyCodexAccountModelCatalog,
  );
}
