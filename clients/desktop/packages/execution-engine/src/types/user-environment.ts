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

// The config shapes and their resolver live in core-runtime (CAN-10295).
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

/**
 * A variable value. Main holds plaintext (`string`); replies to the renderer
 * carry a {@link import('./stored-secrets').StoredSecretValue} in place of
 * every non-empty value marked secret, and saves accept either form.
 */
export type EnvironmentValue = SecretValueInput;

/** The environment config as it crosses IPC, in both directions. */
export type EnvironmentConfigView = EnvironmentConfigData<EnvironmentValue>;
export type EnvironmentDefinitionView = EnvironmentDefinition<EnvironmentValue>;
export type UserEnvironmentEntryView = UserEnvironmentEntry<EnvironmentValue>;

/**
 * IPC response from `loadEnvironmentConfig`. Surfaces whether the host OS
 * has encryption available so the renderer can warn users when saved values
 * would not be encrypted at rest.
 */
export interface LoadEnvironmentConfigSuccessResponse {
  data: EnvironmentConfigView;
  /**
   * True when the native environment-value availability decision returns true.
   * This is distinct from permission to write tokens.
   * Explicit native unavailability or missing storage permits the historical
   * plaintext environment fallback, but never overwrites unreadable ciphertext.
   * Probe failures and denied backends with native availability do not permit
   * plaintext conversion.
   */
  encryptionAvailable: boolean;
}

/** Failed reads contain no data: callers must retain last-known-good state. */
export interface LoadEnvironmentConfigErrorResponse {
  ok: false;
  error: string;
  secureStorageFailure?: SecureStorageFailure;
}

export type LoadEnvironmentConfigResponse =
  | LoadEnvironmentConfigSuccessResponse
  | LoadEnvironmentConfigErrorResponse;

/** Successful IPC response from `saveEnvironmentConfig`. */
export interface SaveEnvironmentConfigSuccessResponse {
  ok: true;
  data: EnvironmentConfigView;
  encryptionAvailable: boolean;
}

/** Structured IPC validation/error response from `saveEnvironmentConfig`. */
export interface SaveEnvironmentConfigErrorResponse {
  ok: false;
  error: string;
  /** Set when a kept stored secret could not be honoured. */
  storedSecretError?: StoredSecretErrorCode;
  secureStorageFailure?: SecureStorageFailure;
}

/** IPC response from `saveEnvironmentConfig`. */
export type SaveEnvironmentConfigResponse =
  | SaveEnvironmentConfigSuccessResponse
  | SaveEnvironmentConfigErrorResponse;

/** Describes where an environment is currently referenced. */
export interface EnvironmentUsage {
  environmentId: string;
  kind: 'global-runtime' | 'workspace-runtime' | 'parent';
  runtime?: EnvironmentRuntime;
  workspaceId?: string;
  workspaceName?: string;
  childEnvironmentId?: string;
}

// ---------------------------------------------------------------------------
// Persisted on-disk shapes (contract between renderer and main)
//
// These shapes describe `environments.json` (version 2). The frontend never
// reads/writes them directly — only main does — but they live in shared so
// both sides agree on the format and so backend tests can import them
// without a circular dependency on backend types.
// ---------------------------------------------------------------------------

/**
 * On-disk representation of a single {@link EnvironmentDefinition}.
 *
 * Exactly one of `encryptedVariables` or `plaintextVariables` is populated:
 *  - When native availability is true and the secure policy permits writing,
 *    the backend encrypts the variable list and stores the base64
 *    ciphertext in `encryptedVariables`.
 *  - Only explicit native unavailability or missing storage lets the backend
 *    persist safely readable values verbatim in
 *    `plaintextVariables` and surfaces `encryptionAvailable: false` to the
 *    renderer so it can warn the user.
 */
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

/**
 * On-disk shape of `environments.json`. The `version` discriminator
 * differentiates this file from the legacy `user-environment.json` (which
 * the backend migrates from when present).
 */
export interface PersistedEnvironmentConfigFile {
  version: 2;
  data: {
    environments: PersistedEnvironmentDefinition[];
    globalRuntimes: EnvironmentRuntimeAssignments;
    workspaceAssignments: WorkspaceEnvironmentAssignment[];
  };
}

// ---------------------------------------------------------------------------
// Legacy version-1 file shape
//
// `user-environment.json` predates the Environments page. Main still reads it
// once to migrate it into `environments.json`; nothing else uses it.
// ---------------------------------------------------------------------------

/**
 * Contents of the legacy version-1 `user-environment.json`: the variables
 * that became the Overall environment.
 *
 * @deprecated Read only by the version-2 migration.
 */
export interface UserEnvironmentData {
  uiMode: UserEnvironmentUiMode;
  variables: UserEnvironmentEntry[];
}
