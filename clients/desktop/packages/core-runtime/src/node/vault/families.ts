import {
  MODEL_GATEWAY_DOCUMENT_MAX_BYTES,
  type CoreIntegrationCredentialSetParams,
} from '@canopy/protocol/canopy-core';
import { VAULT_SECRET_MAX_BYTES } from './repository/record-format';

/** Every family name the closed table knows; a new family adds one here and one row. */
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
  | 'workflow-vault-keys'
  | 'mcp-server'
  | 'model-gateway'
  | 'local-model-gateway';

export type VaultCredentialKind =
  CoreIntegrationCredentialSetParams['credentialKind'];

/**
 * Who holds the authoritative copy. `mirror`: the legacy file, with a fenced
 * daemon copy; `owned`: the vault, whose custody journal commits with every
 * write (CF-0b); `migration` and `copy-slot`: ADR 7 machinery;
 * `independent`: a daemon-only record.
 */
export type VaultFamilyCustody =
  | 'mirror'
  | 'owned'
  | 'migration'
  | 'copy-slot'
  | 'independent';

/**
 * One vault credential family (CAN-10238 CF-0). Adding a family is one row;
 * the generic authority, the credential module and the daemon composition
 * read every behavior from it. A row is data, never a grant.
 */
export interface DaemonVaultFamilyRow {
  readonly family: DaemonVaultFamily;
  /** `reserved` families mint no writer and answer `capability_unavailable`. */
  readonly state: 'active' | 'reserved';
  /** The ticket that owns the family's move. */
  readonly owner: string;
  /** How clients write it: G's `credential.set` kind, a family operation, or not at all. */
  readonly wire:
    | { readonly op: 'credential.set'; readonly kind: VaultCredentialKind }
    | { readonly op: 'family' }
    | { readonly op: 'none' };
  readonly custody: VaultFamilyCustody;
  /**
   * What `ifAbsent` means. `converge`: unchanged only for a copy fenced to
   * the same identity, pin and generation (CAN-10232; a journaled copy must
   * also be available), served only without `owned` custody; `create-only`:
   * an available copy the record pins is left unchanged, only a seed's own
   * failed create (or failed replace of it) is replaced, committed
   * bytes are never overwritten, and a cleared family (a record or the clear
   * marker, no entry) stays cleared until a set; served only with `owned`
   * custody ({@link servedVaultFamilySeed}); `install-once`: `create-only`,
   * except a held copy is `unchanged` only when its bytes equal the seed's
   * (compared in constant time) and is otherwise a `conflict` that writes
   * nothing, and with clear `never` a cleared family (its entry deleted out
   * of band) takes the seed, also served only with `owned` custody;
   * `newest-wins`: per record, the newest
   * `updatedAt` wins and tombstones count (declared for the future
   * `mcp-oauth-tokens` row, CAN-10239; not implemented); `none`: no seed.
   * A seed this core doesn't serve is refused, never treated as another mode.
   */
  readonly seed:
    | 'converge'
    | 'create-only'
    | 'install-once'
    | 'newest-wins'
    | 'none';
  /**
   * `never` refuses every clear. A journaled row's clear is fenced (q-6): it
   * deletes only while the custody record is the one it read, and marks a
   * family with no rows as cleared. It never consults the legacy file.
   */
  readonly clear: 'allowed' | 'never';
  /** One sealed entry per family: a single secret, or a versioned document. */
  readonly codec: 'secret' | 'document';
  /** Fixed, non-identifying entry label; null where the family's own writer labels it. */
  readonly label: string | null;
  /** The legacy ciphertext the generation hashes; null without one. */
  readonly legacy: { readonly fileName: string } | null;
  /** In-daemon `resolve()` purposes; empty resolves nothing. */
  readonly readPurposes: readonly string[];
  /** Whether committed writes advance a cache epoch (the PR reads, CAN-4109). */
  readonly epoch: boolean;
  /** `composition`: only trusted composition selects its writer (CAN-6997). */
  readonly selection: 'composition' | null;
  /**
   * `debt`: execution consumers in Electron main may read it once custody is
   * `owned` (q-10 (a), named debt removed with Lane 3); `none`: never.
   */
  readonly executionRead: 'none' | 'debt';
  /** Largest material the authority writes. */
  readonly maxBytes: number;
  /**
   * The `slot_migration_v1:<family>` custody journal (r6 §6 C′, q-15 "a"),
   * always the family's own name; null keeps the row on its sidecar fence.
   * An `owned` row must have one. Each custody has its own family name (the
   * PAT's is `github-pat.owned`), so a record of another custody in the slot
   * is never this row's fence.
   */
  readonly journalSlot: string | null;
}

/** The PAT's resolve purposes, unchanged from CAN-4415. */
export const GITHUB_PAT_READ_PURPOSES = Object.freeze([
  'git-push',
  'git-fetch',
  'github-api',
  'github-api-write',
] as const);

/**
 * The in-daemon execution read (r6 §7.1 part 1): a row that lists it may
 * serve `createDaemonExecutionSecretReader`. Nothing crosses the wire.
 */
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
  // Keeps its qualified fence sidecar until CAN-4736.
  journalSlot: null,
} as const);

/**
 * The PAT under owned custody (CF-0b). Its own family name, so builds before
 * it, which filter by exact family, can neither read nor delete it. Reserved
 * until CAN-4736 switches the PAT's custody, which then retires the mirror
 * row's sidecar.
 */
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

/**
 * The Linear API token (CAN-10292): a mirror of main's legacy file, seeded
 * over `credential.set` and fenced by its custody journal (q-15 C′), never a
 * sidecar. `executionRead: 'debt'` stays inert under mirror custody (CF-0r
 * answers `custodyLegacy`).
 */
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

/**
 * CAN-10593 (L-3): the Linear token under owned custody, following
 * `github-pat.owned`: its own family name and journal, so builds before it
 * neither read nor delete it. Its one write here is the seed, fenced to
 * main's file: the import. A plain `credential.set` or `clear` is
 * unsupported; L-3b adds the owned save as its own instruction.
 * Reserved (inert) until L-3b activates it with main's
 * `LINEAR_TOKEN_OWNED_CUSTODY` and demotes the mirror row to `wire: none`,
 * keeping that row's writer for the cleanup.
 */
export const LINEAR_TOKEN_OWNED_FAMILY_ROW: DaemonVaultFamilyRow =
  Object.freeze({
    family: 'linear-token.owned',
    state: 'reserved',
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

/**
 * The user's environments (CAN-10295): one document holding every
 * environment with plaintext values, the global runtimes and the workspace
 * assignments. A mirror of main's `<secure>/environments.json`, seeded over
 * `core.vault.family.seed` and fenced by its custody journal. The
 * `stored-secret` `environment` read-table row stays legacy until custody
 * moves.
 */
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
    // Below the vault's 1 MB entry and the seed's 1,000,000-character bound.
    maxBytes: 900_000,
    journalSlot: 'user-environment-secrets',
  } as const);

/**
 * CAN-5865 q-11 route B (Windows only): Electron main's Remote Control device
 * key, sealed to the spawn secret over core.vault.family.seed and served only
 * in the daemon's spawn owner epoch. wire: family, so unlike macOS's B3 copy
 * slot it has no exact-build-principal guarantee. Selected only by win32
 * composition. See the CAN-5865 decision note (q-11).
 */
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
    // Documents the file only; the daemon composes its path.
    legacy: Object.freeze({ fileName: 'remote-control-identity.key' }),
    readPurposes: Object.freeze([]),
    epoch: false,
    selection: 'composition',
    executionRead: 'none',
    maxBytes: VAULT_SECRET_MAX_BYTES,
    journalSlot: 'remote-control-device-key.mirror',
  } as const);

/** Main's workflow key file under the data root, as the daemon composes its path. */
export const WORKFLOW_VAULT_KEYS_FILE = 'workflow-vault-keys-v1.bin';

/**
 * CAN-10549 (WF-1b): Electron main's workflow data keys, the canonical
 * `workflow-vault-keys-v1.bin` document (`version: 1` and three base64
 * 32-byte keys), sealed to the spawn secret over core.vault.family.seed and
 * resolved only in the daemon, by its record sealer. `owned` here means the
 * vault copy is never replaced or deleted by a lookup when main's file
 * changes or disappears, not that main stopped holding the keys: main and
 * the vault both hold them, the named debt until every main sealer consumer
 * moves and main stops creating keys (q-16 b).
 */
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
    // The daemon's workflow-scoped flag selects it, never the device key's.
    selection: 'composition',
    executionRead: 'none',
    // The seed module bounds the wire material, the ~333-character sealed
    // `cvs1.` envelope; the authority bounds the 218-byte document.
    maxBytes: 512,
    journalSlot: 'workflow-vault-keys',
  } as const);

/**
 * CAN-10581 (M-1a): reserves the MCP server secrets family, one document of
 * every server's non-empty stored-secret slots with their destinations
 * (`mcp-server-secrets-document.ts`), the OAuth client secret included.
 * Inert: no writer, journal, seed or reader is composed, and the
 * `stored-secret` `mcp.server` read-table row stays family null, so
 * execution reads still come from the plaintext server files. M-1b owns
 * the document and sets `selection: 'composition'` as a daemon flag
 * activates the row; until then a reserved row mints nothing either way,
 * and null keeps the daemon golden's composition-row list unchanged.
 */
export const MCP_SERVER_SECRETS_FAMILY_ROW: DaemonVaultFamilyRow =
  Object.freeze({
    family: 'mcp-server',
    state: 'reserved',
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
    selection: null,
    executionRead: 'debt',
    // The user-environment-secrets bound, below the vault's 1 MB entry.
    maxBytes: 900_000,
    journalSlot: 'mcp-server',
  } as const);

/**
 * The gateway custody's own read of a family document (CAN-10597): the
 * authority's whole document, read before a rewrite and for the lease's slot
 * selection; never served by `core.vault.executionSecret.read`.
 */
export const MODEL_GATEWAY_CUSTODY_PURPOSE = 'model-gateway-custody';

/** Below the vault's 1 MB entry and the seed's 1,000,000-character bound. */
const MODEL_GATEWAY_FAMILY_MAX_BYTES = MODEL_GATEWAY_DOCUMENT_MAX_BYTES;

/**
 * CAN-10597 (G-1): Electron main's AI gateway key file, the whole document of
 * every account's slots keyed exactly as main keys them
 * (`model-gateway-document.ts`), plaintext in the vault. Reserved (inert):
 * the gateway custody (`model-gateway-custody.ts`) refuses every operation,
 * and no seed or reader is served, until G-2 moves main's writers and readers
 * onto it. A key is read only through the custody's slot selection and owner
 * check, never whole through `core.vault.executionSecret.read`. The custody
 * writes through its own put (`model-gateway-family.ts`), never the owned
 * family set.
 */
export const MODEL_GATEWAY_FAMILY_ROW: DaemonVaultFamilyRow = Object.freeze({
  family: 'model-gateway',
  state: 'reserved',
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

/**
 * CAN-10597 (G-1): the device AI gateway's record, its config, keys,
 * migration notices and kept-account choices as one document
 * (`local-model-gateway-document.ts`). Account `device`: it survives sign-out
 * and account replacement. Reserved (inert) like `model-gateway`; only its
 * create-only seed is served until leg G-1b adds its custody.
 */
export const LOCAL_MODEL_GATEWAY_FAMILY_ROW: DaemonVaultFamilyRow =
  Object.freeze({
    family: 'local-model-gateway',
    state: 'reserved',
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

/**
 * Closed custody table; reserving a family does not move its legacy writer.
 * `cloud-account` stays reserved unless trusted CAN-6997 composition selects
 * the daemon's independent login record. An active `selection: 'composition'`
 * row mints a writer only when composition selects it too. No client writer
 * is transferred.
 */
export const DAEMON_VAULT_FAMILY_ROWS: readonly DaemonVaultFamilyRow[] =
  Object.freeze([
    GITHUB_PAT_FAMILY_ROW,
    GITHUB_PAT_OWNED_FAMILY_ROW,
    LINEAR_TOKEN_FAMILY_ROW,
    LINEAR_TOKEN_OWNED_FAMILY_ROW,
    USER_ENVIRONMENT_SECRETS_FAMILY_ROW,
    Object.freeze({
      family: 'copilot-account',
      state: 'reserved',
      owner: 'CAN-4513',
      wire: Object.freeze({ op: 'none' }),
      custody: 'migration',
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
    // macOS: ADR 7 copy slot over the B3 channel, keeping its
    // exact-build-principal guarantee. Windows uses
    // remote-control-device-key.mirror (q-11).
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
    MODEL_GATEWAY_FAMILY_ROW,
    LOCAL_MODEL_GATEWAY_FAMILY_ROW,
  ]);

/**
 * The `ifAbsent` meaning a row's seed is served with, or null when it is
 * refused. `create-only` and `install-once` take effect with `owned` custody
 * (CF-0b): under `mirror` the read fence deletes any copy the legacy
 * generation outran, so such a seed would claim a copy the next read deletes.
 * `converge` is never served with `owned` custody: it would overwrite the
 * vault's only copy.
 */
export function servedVaultFamilySeed(
  row: DaemonVaultFamilyRow,
): 'converge' | 'create-only' | 'install-once' | null {
  if (row.seed === 'converge' && row.custody !== 'owned') return 'converge';
  if (
    (row.seed === 'create-only' || row.seed === 'install-once') &&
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

/** A kind's active row first: a reserved custody successor shares its kind. */
export function daemonVaultFamilyRowForKind(
  kind: VaultCredentialKind,
  rows: readonly DaemonVaultFamilyRow[] = DAEMON_VAULT_FAMILY_ROWS,
): DaemonVaultFamilyRow | null {
  const claims = rows.filter(
    (row) => row.wire.op === 'credential.set' && row.wire.kind === kind,
  );
  return claims.find((row) => row.state === 'active') ?? claims[0] ?? null;
}

/** The row's custody journal slot, or null; an `owned` row without one is refused. */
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
