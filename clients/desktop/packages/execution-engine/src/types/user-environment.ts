import type { SecureStorageFailure } from './secure-storage';
import type { SecretValueInput, StoredSecretErrorCode } from './stored-secrets';
import type {
  DefaultEnvironmentKind,
  EnvironmentConfigData,
  EnvironmentDefinition,
  EnvironmentRuntime,
  EnvironmentRuntimeAssignments,
  UserEnvironmentEntry,
  UserEnvironmentUiMode,
  WorkspaceEnvironmentAssignment,
} from '@canopy/core-runtime/user-environment';

export type {
  DefaultEnvironmentKind,
  EnvironmentConfigData,
  EnvironmentDefinition,
  EnvironmentRuntime,
  EnvironmentRuntimeAssignments,
  ResolveEnvironmentRequest,
  ResolvedEnvironment,
  UserEnvironmentEntry,
  UserEnvironmentUiMode,
  WorkspaceEnvironmentAssignment,
} from '@canopy/core-runtime/user-environment';

export type EnvironmentValue = SecretValueInput;

export type EnvironmentConfigView = EnvironmentConfigData<EnvironmentValue>;
export type EnvironmentDefinitionView = EnvironmentDefinition<EnvironmentValue>;
export type UserEnvironmentEntryView = UserEnvironmentEntry<EnvironmentValue>;

export interface LoadEnvironmentConfigSuccessResponse {
  data: EnvironmentConfigView;
  encryptionAvailable: boolean;
}

export interface LoadEnvironmentConfigErrorResponse {
  ok: false;
  error: string;
  secureStorageFailure?: SecureStorageFailure;
}

export type LoadEnvironmentConfigResponse =
  | LoadEnvironmentConfigSuccessResponse
  | LoadEnvironmentConfigErrorResponse;

export interface SaveEnvironmentConfigSuccessResponse {
  ok: true;
  data: EnvironmentConfigView;
  encryptionAvailable: boolean;
}

export interface SaveEnvironmentConfigErrorResponse {
  ok: false;
  error: string;
  storedSecretError?: StoredSecretErrorCode;
  secureStorageFailure?: SecureStorageFailure;
}

export type SaveEnvironmentConfigResponse =
  | SaveEnvironmentConfigSuccessResponse
  | SaveEnvironmentConfigErrorResponse;

export interface EnvironmentUsage {
  environmentId: string;
  kind: 'global-runtime' | 'workspace-runtime' | 'parent';
  runtime?: EnvironmentRuntime;
  workspaceId?: string;
  workspaceName?: string;
  childEnvironmentId?: string;
}

export interface PersistedEnvironmentDefinition {
  id: string;
  name: string;
  parentId: string | null;
  isDefault: boolean;
  defaultKind?: DefaultEnvironmentKind;
  uiMode: UserEnvironmentUiMode;
  encryptedVariables?: string;
  plaintextVariables?: UserEnvironmentEntry[];
  createdAt: string;
  updatedAt: string;
}

export interface PersistedEnvironmentConfigFile {
  version: 2;
  data: {
    environments: PersistedEnvironmentDefinition[];
    globalRuntimes: EnvironmentRuntimeAssignments;
    workspaceAssignments: WorkspaceEnvironmentAssignment[];
  };
}

export interface UserEnvironmentData {
  uiMode: UserEnvironmentUiMode;
  variables: UserEnvironmentEntry[];
}
