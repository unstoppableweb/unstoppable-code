import {
  MODEL_GATEWAY_DOCUMENT_MAX_BYTES,
  type CoreIntegrationCredentialSetParams,
} from '@canopy/protocol/canopy-core';
import { VAULT_SECRET_MAX_BYTES } from './repository/record-format';

export type DaemonVaultFamily =
  | 'github-pat'
  | 'github-pat.owned'
  | 'linear-token'
  | 'linear-token.owned'
  | 'user-environment-secrets'
  | 'copilot-account'
  | 'cloud-account'
  | 'remote-control-device-key'
  | 'remote-control-device-key.mirror'
  | 'remote-control-host-key'
  | 'workflow-vault-keys'
  | 'mcp-server'
  | 'model-gateway'
  | 'local-model-gateway'
  | 'mcp-oauth-tokens'
  | 'account-proxy-keys'
  | 'jira-connections';

export type VaultCredentialKind =
  CoreIntegrationCredentialSetParams['credentialKind'];

export type VaultFamilyCustody =
  | 'mirror'
  | 'owned'
  | 'migration'
  | 'copy-slot'
  | 'independent';

export interface DaemonVaultFamilyRow {
  readonly family: DaemonVaultFamily;
  readonly state: 'active' | 'reserved';
  readonly owner: string;
  readonly wire:
    | { readonly op: 'credential.set'; readonly kind: VaultCredentialKind }
    | { readonly op: 'family' }
    | { readonly op: 'none' };
  readonly custody: VaultFamilyCustody;
  readonly seed:
    | 'converge'
    | 'create-only'
    | 'install-once'
    | 'newest-wins'
    | 'none';
  readonly clear: 'allowed' | 'never';
  readonly codec: 'secret' | 'document';
  readonly label: string | null;
  readonly legacy: { readonly fileName: string } | null;
  readonly readPurposes: readonly string[];
  readonly epoch: boolean;
  readonly selection: 'composition' | null;
  readonly executionRead: 'none' | 'debt';
  readonly maxBytes: number;
  readonly journalSlot: string | null;
}

export const GITHUB_PAT_READ_PURPOSES = Object.freeze([
  'git-push',
  'git-fetch',
  'github-api',
  'github-api-write',
] as const);

export const VAULT_FAMILY_EXECUTION_PURPOSE = 'execution-secret';

export const GITHUB_PAT_FAMILY_ROW: DaemonVaultFamilyRow = Object.freeze({
  family: 'github-pat',
  state: 'active',
  owner: 'CAN-4415',
  wire: Object.freeze({ op: 'credential.set', kind: 'github.pat' }),
  custody: 'mirror',
  seed: 'converge',
  clear: 'allowed',
  codec: 'secret',
  label: 'GitHub',
  legacy: Object.freeze({ fileName: 'github-pat.enc' }),
  readPurposes: Object.freeze([
    ...GITHUB_PAT_READ_PURPOSES,
    VAULT_FAMILY_EXECUTION_PURPOSE,
  ]),
  epoch: true,
  selection: null,
  executionRead: 'debt',
  maxBytes: VAULT_SECRET_MAX_BYTES,
  journalSlot: null,
} as const);

export const GITHUB_PAT_OWNED_FAMILY_ROW: DaemonVaultFamilyRow = Object.freeze({
  family: 'github-pat.owned',
  state: 'reserved',
  owner: 'CAN-4736',
  wire: Object.freeze({ op: 'credential.set', kind: 'github.pat' }),
  custody: 'owned',
  seed: 'create-only',
  clear: 'allowed',
  codec: 'secret',
  label: 'GitHub',
  legacy: Object.freeze({ fileName: 'github-pat.enc' }),
  readPurposes: GITHUB_PAT_FAMILY_ROW.readPurposes,
  epoch: true,
  selection: null,
  executionRead: 'debt',
  maxBytes: VAULT_SECRET_MAX_BYTES,
  journalSlot: 'github-pat.owned',
} as const);

export const LINEAR_TOKEN_FAMILY_ROW: DaemonVaultFamilyRow = Object.freeze({
  family: 'linear-token',
  state: 'active',
  owner: 'CAN-4178',
  wire: Object.freeze({ op: 'credential.set', kind: 'linear.apiToken' }),
  custody: 'mirror',
  seed: 'converge',
  clear: 'allowed',
  codec: 'secret',
  label: 'Linear',
  legacy: Object.freeze({ fileName: 'linear-token.enc' }),
  readPurposes: Object.freeze([VAULT_FAMILY_EXECUTION_PURPOSE]),
  epoch: false,
  selection: null,
  executionRead: 'debt',
  maxBytes: VAULT_SECRET_MAX_BYTES,
  journalSlot: 'linear-token',
} as const);

export const LINEAR_TOKEN_OWNED_FAMILY_ROW: DaemonVaultFamilyRow =
  Object.freeze({
    family: 'linear-token.owned',
    state: 'active',
    owner: 'CAN-10593',
    wire: Object.freeze({ op: 'credential.set', kind: 'linear.apiToken' }),
    custody: 'owned',
    seed: 'create-only',
    clear: 'allowed',
    codec: 'secret',
    label: 'Linear',
    legacy: Object.freeze({ fileName: 'linear-token.enc' }),
    readPurposes: Object.freeze([VAULT_FAMILY_EXECUTION_PURPOSE]),
    epoch: false,
    selection: null,
    executionRead: 'debt',
    maxBytes: VAULT_SECRET_MAX_BYTES,
    journalSlot: 'linear-token.owned',
  } as const);

export const USER_ENVIRONMENT_SECRETS_FAMILY_ROW: DaemonVaultFamilyRow =
  Object.freeze({
    family: 'user-environment-secrets',
    state: 'active',
    owner: 'CAN-10295',
    wire: Object.freeze({ op: 'family' }),
    custody: 'mirror',
    seed: 'converge',
    clear: 'never',
    codec: 'document',
    label: 'Environments',
    legacy: Object.freeze({ fileName: 'environments.json' }),
    readPurposes: Object.freeze([VAULT_FAMILY_EXECUTION_PURPOSE]),
    epoch: false,
    selection: null,
    executionRead: 'debt',
    maxBytes: 900_000,
    journalSlot: 'user-environment-secrets',
  } as const);

export const REMOTE_CONTROL_DEVICE_KEY_MIRROR_FAMILY_ROW: DaemonVaultFamilyRow =
  Object.freeze({
    family: 'remote-control-device-key.mirror',
    state: 'active',
    owner: 'CAN-5865',
    wire: Object.freeze({ op: 'family' }),
    custody: 'mirror',
    seed: 'converge',
    clear: 'never',
    codec: 'secret',
    label: 'Remote Control device key',
    legacy: Object.freeze({ fileName: 'remote-control-identity.key' }),
    readPurposes: Object.freeze([]),
    epoch: false,
    selection: 'composition',
    executionRead: 'none',
    maxBytes: VAULT_SECRET_MAX_BYTES,
    journalSlot: 'remote-control-device-key.mirror',
  } as const);

export const COPILOT_ACCOUNT_FAMILY_ROW: DaemonVaultFamilyRow = Object.freeze({
  family: 'copilot-account',
  state: 'active',
  owner: 'CAN-4513',
  wire: Object.freeze({ op: 'none' }),
  custody: 'migration',
  seed: 'none',
  clear: 'never',
  codec: 'secret',
  label: null,
  legacy: Object.freeze({ fileName: 'copilot-account.enc' }),
  readPurposes: Object.freeze(['quota', 'models', 'turn']),
  epoch: true,
  selection: 'composition',
  executionRead: 'none',
  maxBytes: VAULT_SECRET_MAX_BYTES,
  journalSlot: null,
} as const);

export const WORKFLOW_VAULT_KEYS_FILE = 'workflow-vault-keys-v1.bin';

export const WORKFLOW_VAULT_KEYS_FAMILY_ROW: DaemonVaultFamilyRow =
  Object.freeze({
    family: 'workflow-vault-keys',
    state: 'active',
    owner: 'CAN-10549',
    wire: Object.freeze({ op: 'family' }),
    custody: 'owned',
    seed: 'install-once',
    clear: 'never',
    codec: 'document',
    label: 'Workflow data keys',
    legacy: Object.freeze({ fileName: WORKFLOW_VAULT_KEYS_FILE }),
    readPurposes: Object.freeze(['workflow-seal']),
    epoch: false,
    selection: 'composition',
    executionRead: 'none',
    maxBytes: 512,
    journalSlot: 'workflow-vault-keys',
  } as const);

export const MCP_SERVER_SECRETS_FAMILY_ROW: DaemonVaultFamilyRow =
  Object.freeze({
    family: 'mcp-server',
    state: 'active',
    owner: 'CAN-10581',
    wire: Object.freeze({ op: 'none' }),
    custody: 'owned',
    seed: 'none',
    clear: 'never',
    codec: 'document',
    label: 'MCP server secrets',
    legacy: null,
    readPurposes: Object.freeze([VAULT_FAMILY_EXECUTION_PURPOSE]),
    epoch: false,
    selection: 'composition',
    executionRead: 'debt',
    maxBytes: 900_000,
    journalSlot: 'mcp-server',
  } as const);

export const REMOTE_CONTROL_HOST_SESSION_PURPOSE =
  'remote-control-host-session';

export const REMOTE_CONTROL_HOST_KEY_FAMILY_ROW: DaemonVaultFamilyRow =
  Object.freeze({
    family: 'remote-control-host-key',
    state: 'active',
    owner: 'CAN-10761',
    wire: Object.freeze({ op: 'none' }),
    custody: 'owned',
    seed: 'none',
    clear: 'never',
    codec: 'secret',
    label: 'Remote Control host key',
    legacy: null,
    readPurposes: Object.freeze([REMOTE_CONTROL_HOST_SESSION_PURPOSE]),
    epoch: false,
    selection: 'composition',
    executionRead: 'none',
    maxBytes: 256,
    journalSlot: 'remote-control-host-key',
  } as const);

export const MODEL_GATEWAY_CUSTODY_PURPOSE = 'model-gateway-custody';

const MODEL_GATEWAY_FAMILY_MAX_BYTES = MODEL_GATEWAY_DOCUMENT_MAX_BYTES;

export const MODEL_GATEWAY_FAMILY_ROW: DaemonVaultFamilyRow = Object.freeze({
  family: 'model-gateway',
  state: 'active',
  owner: 'CAN-6998',
  wire: Object.freeze({ op: 'family' }),
  custody: 'owned',
  seed: 'create-only',
  clear: 'allowed',
  codec: 'document',
  label: 'AI gateway keys',
  legacy: Object.freeze({ fileName: 'model-gateway-credentials.json' }),
  readPurposes: Object.freeze([
    VAULT_FAMILY_EXECUTION_PURPOSE,
    MODEL_GATEWAY_CUSTODY_PURPOSE,
  ]),
  epoch: false,
  selection: null,
  executionRead: 'debt',
  maxBytes: MODEL_GATEWAY_FAMILY_MAX_BYTES,
  journalSlot: 'model-gateway',
} as const);

export const LOCAL_MODEL_GATEWAY_FAMILY_ROW: DaemonVaultFamilyRow =
  Object.freeze({
    family: 'local-model-gateway',
    state: 'active',
    owner: 'CAN-6998',
    wire: Object.freeze({ op: 'family' }),
    custody: 'owned',
    seed: 'create-only',
    clear: 'allowed',
    codec: 'document',
    label: 'Device AI gateway',
    legacy: Object.freeze({ fileName: 'local-model-gateway.json' }),
    readPurposes: Object.freeze([
      VAULT_FAMILY_EXECUTION_PURPOSE,
      MODEL_GATEWAY_CUSTODY_PURPOSE,
    ]),
    epoch: false,
    selection: null,
    executionRead: 'debt',
    maxBytes: MODEL_GATEWAY_FAMILY_MAX_BYTES,
    journalSlot: 'local-model-gateway',
  } as const);

export const MCP_OAUTH_TOKEN_AUTHORITY_PURPOSE = 'mcp-oauth-token-authority';

export const MCP_OAUTH_TOKENS_FILE = 'mcp-oauth-tokens.json';

export const MCP_OAUTH_TOKENS_FAMILY_ROW: DaemonVaultFamilyRow = Object.freeze({
  family: 'mcp-oauth-tokens',
  state: 'active',
  owner: 'CAN-10239',
  wire: Object.freeze({ op: 'family' }),
  custody: 'owned',
  seed: 'newest-wins',
  clear: 'allowed',
  codec: 'document',
  label: 'MCP sign-ins',
  legacy: Object.freeze({ fileName: MCP_OAUTH_TOKENS_FILE }),
  readPurposes: Object.freeze([MCP_OAUTH_TOKEN_AUTHORITY_PURPOSE]),
  epoch: false,
  selection: null,
  executionRead: 'debt',
  maxBytes: 900_000,
  journalSlot: 'mcp-oauth-tokens',
} as const);

export const ACCOUNT_PROXY_KEYS_PURPOSE = 'account-proxy-connection';

export const ACCOUNT_PROXY_KEYS_FILE = 'account-proxy-credentials.json';

export const ACCOUNT_PROXY_KEYS_FAMILY_ROW: DaemonVaultFamilyRow =
  Object.freeze({
    family: 'account-proxy-keys',
    state: 'active',
    owner: 'CAN-10760',
    wire: Object.freeze({ op: 'family' }),
    custody: 'mirror',
    seed: 'converge',
    clear: 'never',
    codec: 'document',
    label: 'Account proxy keys',
    legacy: Object.freeze({ fileName: ACCOUNT_PROXY_KEYS_FILE }),
    readPurposes: Object.freeze([ACCOUNT_PROXY_KEYS_PURPOSE]),
    epoch: false,
    selection: null,
    executionRead: 'none',
    maxBytes: 65_536,
    journalSlot: 'account-proxy-keys',
  } as const);

export const JIRA_CONNECTIONS_FAMILY_ROW: DaemonVaultFamilyRow = Object.freeze({
  family: 'jira-connections',
  state: 'active',
  owner: 'CAN-11062',
  wire: Object.freeze({ op: 'none' }),
  custody: 'owned',
  seed: 'none',
  clear: 'allowed',
  codec: 'document',
  label: 'Jira',
  legacy: null,
  readPurposes: Object.freeze([VAULT_FAMILY_EXECUTION_PURPOSE]),
  epoch: false,
  selection: null,
  executionRead: 'debt',
  maxBytes: 262_144,
  journalSlot: 'jira-connections',
} as const);

export const DAEMON_VAULT_FAMILY_ROWS: readonly DaemonVaultFamilyRow[] =
  Object.freeze([
    GITHUB_PAT_FAMILY_ROW,
    GITHUB_PAT_OWNED_FAMILY_ROW,
    Object.freeze({
      ...LINEAR_TOKEN_FAMILY_ROW,
      wire: Object.freeze({ op: 'none' }),
      seed: 'none',
      readPurposes: Object.freeze([]),
      executionRead: 'none',
    } as const),
    LINEAR_TOKEN_OWNED_FAMILY_ROW,
    USER_ENVIRONMENT_SECRETS_FAMILY_ROW,
    COPILOT_ACCOUNT_FAMILY_ROW,
    Object.freeze({
      family: 'cloud-account',
      state: 'reserved',
      owner: 'CAN-6997',
      wire: Object.freeze({ op: 'family' }),
      custody: 'independent',
      seed: 'none',
      clear: 'never',
      codec: 'document',
      label: null,
      legacy: null,
      readPurposes: Object.freeze([]),
      epoch: false,
      selection: 'composition',
      executionRead: 'none',
      maxBytes: VAULT_SECRET_MAX_BYTES,
      journalSlot: null,
    } as const),
    Object.freeze({
      family: 'remote-control-device-key',
      state: 'reserved',
      owner: 'CAN-8407',
      wire: Object.freeze({ op: 'none' }),
      custody: 'copy-slot',
      seed: 'none',
      clear: 'never',
      codec: 'secret',
      label: null,
      legacy: null,
      readPurposes: Object.freeze([]),
      epoch: false,
      selection: null,
      executionRead: 'none',
      maxBytes: VAULT_SECRET_MAX_BYTES,
      journalSlot: null,
    } as const),
    REMOTE_CONTROL_DEVICE_KEY_MIRROR_FAMILY_ROW,
    WORKFLOW_VAULT_KEYS_FAMILY_ROW,
    MCP_SERVER_SECRETS_FAMILY_ROW,
    REMOTE_CONTROL_HOST_KEY_FAMILY_ROW,
    MODEL_GATEWAY_FAMILY_ROW,
    LOCAL_MODEL_GATEWAY_FAMILY_ROW,
    MCP_OAUTH_TOKENS_FAMILY_ROW,
    ACCOUNT_PROXY_KEYS_FAMILY_ROW,
    JIRA_CONNECTIONS_FAMILY_ROW,
  ]);

export function servedVaultFamilySeed(
  row: DaemonVaultFamilyRow,
): 'converge' | 'create-only' | 'install-once' | 'newest-wins' | null {
  if (row.seed === 'converge' && row.custody !== 'owned') return 'converge';
  if (
    (row.seed === 'create-only' ||
      row.seed === 'install-once' ||
      row.seed === 'newest-wins') &&
    row.custody === 'owned'
  )
    return row.seed;
  return null;
}

export function daemonVaultFamilyRow(
  family: string,
  rows: readonly DaemonVaultFamilyRow[] = DAEMON_VAULT_FAMILY_ROWS,
): DaemonVaultFamilyRow | null {
  return rows.find((row) => row.family === family) ?? null;
}

export function daemonVaultFamilyRowForKind(
  kind: VaultCredentialKind,
  rows: readonly DaemonVaultFamilyRow[] = DAEMON_VAULT_FAMILY_ROWS,
): DaemonVaultFamilyRow | null {
  const claims = rows.filter(
    (row) => row.wire.op === 'credential.set' && row.wire.kind === kind,
  );
  return claims.find((row) => row.state === 'active') ?? claims[0] ?? null;
}

export function vaultFamilyJournalSlot(
  row: DaemonVaultFamilyRow,
): string | null {
  if (
    row.journalSlot !== null &&
    (row.journalSlot !== row.family ||
      (row.custody !== 'mirror' && row.custody !== 'owned'))
  )
    throw new TypeError('A custody journal slot must be its family.');
  if (row.custody === 'owned' && row.journalSlot === null)
    throw new TypeError('An owned family needs its custody journal.');
  return row.journalSlot;
}
