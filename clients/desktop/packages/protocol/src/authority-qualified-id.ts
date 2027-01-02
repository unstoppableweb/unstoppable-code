import { DEVICE_ID_PATTERN } from './device-relay/device-id';

declare const AUTHORITY_QUALIFIED_ID: unique symbol;

export type AuthorityQualifiedId = string & {
  readonly [AUTHORITY_QUALIFIED_ID]: true;
};

export const WEB_CORE_AUTHORITY_ID = 'web-core';

const PAIRED_COMPUTER_AUTHORITY_PREFIX = 'computer-';

export type IdAuthority =
  | { readonly kind: 'web-core' }
  | { readonly kind: 'paired-computer'; readonly deviceId: string };

export interface ParsedAuthorityQualifiedId {
  readonly authority: IdAuthority;
  readonly authorityId: string;
  readonly localId: string;
}

export function authorityIdOf(authority: IdAuthority): string {
  return authority.kind === 'web-core'
    ? WEB_CORE_AUTHORITY_ID
    : `${PAIRED_COMPUTER_AUTHORITY_PREFIX}${authority.deviceId}`;
}

export function authorityOfId(authorityId: string): IdAuthority | null {
  if (authorityId === WEB_CORE_AUTHORITY_ID) return { kind: 'web-core' };
  if (!authorityId.startsWith(PAIRED_COMPUTER_AUTHORITY_PREFIX)) return null;
  const deviceId = authorityId.slice(PAIRED_COMPUTER_AUTHORITY_PREFIX.length);
  return DEVICE_ID_PATTERN.test(deviceId)
    ? { kind: 'paired-computer', deviceId }
    : null;
}

function isLocalId(localId: string): boolean {
  return localId.length > 0 && !/[:/]/.test(localId);
}

export function parseAuthorityQualifiedId(
  id: string,
): ParsedAuthorityQualifiedId | null {
  const separator = id.indexOf(':');
  if (separator < 0) return null;
  const authorityId = id.slice(0, separator);
  const authority = authorityOfId(authorityId);
  const localId = id.slice(separator + 1);
  if (authority === null || !isLocalId(localId)) return null;
  return { authority, authorityId, localId };
}

export function isAuthorityQualifiedId(id: string): id is AuthorityQualifiedId {
  return parseAuthorityQualifiedId(id) !== null;
}

export function qualifyId(
  authority: IdAuthority,
  localId: string,
): AuthorityQualifiedId {
  const id = `${authorityIdOf(authority)}:${localId}`;
  if (!isLocalId(localId) || !isAuthorityQualifiedId(id))
    throw new RangeError('This id cannot be qualified with an authority.');
  return id;
}

export function isPairedComputerId(id: string): boolean {
  return (
    id.startsWith(PAIRED_COMPUTER_AUTHORITY_PREFIX) &&
    parseAuthorityQualifiedId(id)?.authority.kind === 'paired-computer'
  );
}

const ADDRESS_FIELDS: ReadonlySet<string> = new Set([
  'projectId',
  'workspaceId',
  'worktreeId',
  'workEntryId',
  'taskId',
  'chatId',
  'tabId',
  'scopeId',
]);

const REQUEST_ADDRESS_CONTAINERS: ReadonlySet<string> = new Set([
  'scope',
  'target',
]);

const OPERATION_ADDRESS_CONTAINERS: ReadonlySet<string> = new Set([
  'scope',
  'targetScope',
  'target',
  'owner',
  'resource',
  'ref',
  'from',
  'to',
  'advance',
  'expectedRevisions',
  'files',
]);

const OPERATION_ADDRESS_DEPTH = 3;

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function namesPairedComputer(
  fields: Readonly<Record<string, unknown>>,
): boolean {
  for (const field of ADDRESS_FIELDS) {
    const value = fields[field];
    if (typeof value === 'string' && isPairedComputerId(value)) return true;
  }
  return false;
}

export function requestAddressesPairedComputer(request: unknown): boolean {
  if (!isRecord(request)) return false;
  if (namesPairedComputer(request)) return true;
  for (const container of REQUEST_ADDRESS_CONTAINERS) {
    const value = request[container];
    if (isRecord(value) && namesPairedComputer(value)) return true;
  }
  return false;
}

export const IPC_ADDRESS_CONTAINERS: ReadonlySet<string> = new Set([
  ...OPERATION_ADDRESS_CONTAINERS,
  'context',
  'workspaceTarget',
  'origin',
  'destination',
  'approvalChat',
  'archivedContainer',
  'worktree',
  'worktrees',
  'targets',
  'scopes',
  'entries',
  'sourceProjects',
  'action',
  'managedCommand',
  'rootChat',
  'filters',
  'params',
  'watcher',
  'selectedTab',
  'destinationTab',
  'adhocMigrationSource',
  'request',
  'owner',
  'workspaceAssignments',
  'workspaceSelections',
]);

const IPC_ADDRESS_DEPTH = 6;

const IPC_ADDRESS_BUDGET = 1_000_000;

const ADDRESS_LIST_FIELDS: readonly string[] = Array.from(
  ADDRESS_FIELDS,
  (field) => `${field}s`,
);

function isPlainRecord(
  value: unknown,
): value is Readonly<Record<string, unknown>> {
  if (!isRecord(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function ipcArgumentsAddressPairedComputer(
  args: readonly unknown[],
): boolean {
  const scan = createAddressScan();
  if (scan.charge(args)) return true;
  return args.some(
    (arg) =>
      isWholePairedComputerIdIn(arg) ||
      scan.listArgumentNamesPairedComputer(arg) ||
      scan.visit(arg, IPC_ADDRESS_DEPTH),
  );
}

function isWholePairedComputerIdIn(value: unknown): boolean {
  return typeof value === 'string' && isWholePairedComputerId(value);
}

function isWholePairedComputerId(value: string): boolean {
  if (!value.startsWith(PAIRED_COMPUTER_AUTHORITY_PREFIX)) return false;
  const parsed = parseAuthorityQualifiedId(value);
  return (
    parsed?.authority.kind === 'paired-computer' &&
    /^[A-Za-z0-9._~-]+$/.test(parsed.localId)
  );
}

function createAddressScan(): {
  charge: (value: object) => boolean;
  listArgumentNamesPairedComputer: (argument: unknown) => boolean;
  visit: (value: unknown, depth: number) => boolean;
} {
  const seen = new Map<object, number>();
  const listArguments = new Set<object>();
  let budget = IPC_ADDRESS_BUDGET;
  const charge = (value: object): boolean => {
    budget -= Array.isArray(value) ? value.length + 1 : 1;
    return budget < 0;
  };
  const listsPairedComputer = (
    fields: Readonly<Record<string, unknown>>,
  ): boolean => {
    for (const field of ADDRESS_LIST_FIELDS) {
      const value = fields[field];
      if (!Array.isArray(value) || seen.has(value)) continue;
      seen.set(value, Number.POSITIVE_INFINITY);
      if (charge(value)) return true;
      if (
        value.some(
          (item) => typeof item === 'string' && isPairedComputerId(item),
        )
      )
        return true;
    }
    return false;
  };
  const visit = (value: unknown, depth: number): boolean => {
    if (typeof value !== 'object' || value === null) return false;
    const deepest = seen.get(value);
    if (deepest !== undefined && deepest >= depth) return false;
    seen.set(value, depth);
    if (charge(value)) return true;
    if (Array.isArray(value)) return value.some((item) => visit(item, depth));
    if (!isPlainRecord(value)) return false;
    if (namesPairedComputer(value) || listsPairedComputer(value)) return true;
    if (depth === 0) return false;
    for (const container of IPC_ADDRESS_CONTAINERS) {
      if (visit(value[container], depth - 1)) return true;
    }
    return false;
  };
  const listArgumentNamesPairedComputer = (argument: unknown): boolean => {
    if (!Array.isArray(argument) || listArguments.has(argument)) return false;
    listArguments.add(argument);
    return charge(argument) || argument.some(isWholePairedComputerIdIn);
  };
  return { charge, listArgumentNamesPairedComputer, visit };
}

export function operationAddressesPairedComputer(params: unknown): boolean {
  return addressesWithin(params, OPERATION_ADDRESS_DEPTH);
}

function addressesWithin(value: unknown, depth: number): boolean {
  if (Array.isArray(value))
    return value.some((item) => addressesWithin(item, depth));
  if (!isRecord(value)) return false;
  if (namesPairedComputer(value)) return true;
  if (depth === 0) return false;
  for (const container of OPERATION_ADDRESS_CONTAINERS) {
    if (addressesWithin(value[container], depth - 1)) return true;
  }
  return false;
}
