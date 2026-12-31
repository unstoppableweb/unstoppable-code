import { resolveSecureDataDir } from '../secure-data-dir';

export const SERVICE_KEY_FILE_BACKEND = 'server_file';

export type ServiceVaultStatus =
  | { readonly kind: 'unread'; readonly reason: 'no_daemon' | 'unreadable' }
  | {
      readonly kind: 'read';
      readonly state: string;
      readonly backend: string | null;
      readonly reason?: string;
      readonly loadFailure?: string;
      readonly initialized?: boolean | null;
    };

export type ServiceVaultSelection =
  | { readonly kind: 'default' }
  | {
      readonly kind: 'selected';
      readonly choice: 'native' | typeof SERVICE_KEY_FILE_BACKEND;
    }
  | { readonly kind: 'invalid' }
  | { readonly kind: 'unread' };

export type ServiceVaultSelectionReader = (request: {
  readonly os: string;
  readonly secureDataRoot: string;
}) => Promise<ServiceVaultSelection>;

export type ServiceVaultSelectionWrite =
  | { readonly kind: 'written' }
  | { readonly kind: 'unchanged' }
  | { readonly kind: 'conflict' }
  | { readonly kind: 'unsupported' };

export interface ServiceVaultSelector {
  readonly supportsKeyFile: (os: string) => boolean;
  readonly selectKeyFile: (request: {
    readonly os: string;
    readonly secureDataRoot: string;
  }) => Promise<ServiceVaultSelectionWrite>;
}

export const SERVICE_UNSET_ENVIRONMENT = [
  'CANOPY_DATA_DIR',
  'CANOPY_SECURE_DATA_DIR',
] as const;

export function serviceSecureDataRoot(dataRoot: string): string {
  return resolveSecureDataDir({ dataRoot, environment: {} }).path;
}

export function isServiceVaultOnKeyFile(status: ServiceVaultStatus): boolean {
  return status.kind === 'read' && status.backend === SERVICE_KEY_FILE_BACKEND;
}

export type KeyFileVerdict =
  | { readonly kind: 'chosen' }
  | { readonly kind: 'select' }
  | {
      readonly kind: 'refused';
      readonly reason:
        | 'other_choice'
        | 'invalid_choice'
        | 'unread_choice'
        | 'set_up_without_key_file'
        | 'untold';
    };

export function keyFileVerdict(
  vault: ServiceVaultStatus,
  selection: ServiceVaultSelection,
): KeyFileVerdict {
  switch (selection.kind) {
    case 'selected':
      return selection.choice === SERVICE_KEY_FILE_BACKEND
        ? { kind: 'chosen' }
        : { kind: 'refused', reason: 'other_choice' };
    case 'invalid':
      return { kind: 'refused', reason: 'invalid_choice' };
    case 'unread':
      return { kind: 'refused', reason: 'unread_choice' };
    case 'default':
      break;
  }
  const initialized = vault.kind === 'read' ? vault.initialized : undefined;
  if (initialized === false) return { kind: 'select' };
  return {
    kind: 'refused',
    reason: initialized === true ? 'set_up_without_key_file' : 'untold',
  };
}
