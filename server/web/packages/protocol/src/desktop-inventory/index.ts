import {
  REMOTE_CONTROL_CATALOG_RESULT_MAX_BYTES,
  type RemoteControlCollectionsListResult,
  type RemoteControlMcpListServersResult,
  type RemoteControlPipelineListResult,
  type RemoteControlPluginsListMarketplacesResult,
  type RemoteControlSkillsListResult,
} from '../remote-control/shell';
import type { InstalledItemSnapshot } from '../installed-items';
import { stableStringify } from '../lib/stable-stringify';

export const DESKTOP_INVENTORY_KINDS = [
  'marketplaces',
  'skills',
  'mcp_servers',
  'collections',
  'pipelines',
  'installed_items',
] as const;

export type DesktopInventoryKind = (typeof DESKTOP_INVENTORY_KINDS)[number];

const DESKTOP_INVENTORY_KINDS_SET: ReadonlySet<string> = new Set(
  DESKTOP_INVENTORY_KINDS,
);

export function isDesktopInventoryKind(
  value: unknown,
): value is DesktopInventoryKind {
  return typeof value === 'string' && DESKTOP_INVENTORY_KINDS_SET.has(value);
}

export const DESKTOP_INVENTORY_DEVICE_SCOPE_KEY = '';

const WORKTREE_SCOPE_KEY_SEPARATOR = ':';

export function buildWorktreeInventoryScopeKey(
  workspaceLocalId: string,
  worktreeLocalId: string,
): string {
  const parts = [
    ['workspaceLocalId', workspaceLocalId],
    ['worktreeLocalId', worktreeLocalId],
  ] as const;
  for (const [label, value] of parts) {
    if (value.length === 0) {
      throw new Error(`${label} must not be empty.`);
    }
    if (value.includes(WORKTREE_SCOPE_KEY_SEPARATOR)) {
      throw new Error(
        `${label} must not contain "${WORKTREE_SCOPE_KEY_SEPARATOR}".`,
      );
    }
  }
  return `${workspaceLocalId}${WORKTREE_SCOPE_KEY_SEPARATOR}${worktreeLocalId}`;
}

export interface WorktreeInventoryScope {
  workspaceLocalId: string;
  worktreeLocalId: string;
}

export function parseWorktreeInventoryScopeKey(
  scopeKey: string,
): WorktreeInventoryScope | null {
  const parts = scopeKey.split(WORKTREE_SCOPE_KEY_SEPARATOR);
  if (parts.length !== 2) return null;
  const [workspaceLocalId, worktreeLocalId] = parts;
  if (!workspaceLocalId || !worktreeLocalId) return null;
  return { workspaceLocalId, worktreeLocalId };
}

export function isDesktopInventoryScopeKeyValid(
  kind: DesktopInventoryKind,
  scopeKey: string,
): boolean {
  if (scopeKey.length > MAX_DESKTOP_INVENTORY_SCOPE_KEY_LENGTH) return false;
  return kind === 'pipelines'
    ? parseWorktreeInventoryScopeKey(scopeKey) !== null
    : scopeKey === DESKTOP_INVENTORY_DEVICE_SCOPE_KEY;
}

export interface DesktopInventoryPayloadMap {
  marketplaces: RemoteControlPluginsListMarketplacesResult;
  skills: RemoteControlSkillsListResult;
  mcp_servers: RemoteControlMcpListServersResult;
  collections: RemoteControlCollectionsListResult;
  pipelines: RemoteControlPipelineListResult;
  installed_items: InstalledItemSnapshot;
}

export interface DesktopInventoryDocumentOf<K extends DesktopInventoryKind> {
  kind: K;
  scopeKey: string;
  contentHash: string;
  capturedAt: string;
  payload: DesktopInventoryPayloadMap[K];
}

export type DesktopInventoryDocument<
  K extends DesktopInventoryKind = DesktopInventoryKind,
> = {
  [P in K]: DesktopInventoryDocumentOf<P>;
}[K];

export interface DesktopInventoryRemoval {
  kind: DesktopInventoryKind;
  scopeKey: string;
}

export const MAX_DESKTOP_INVENTORY_DOCUMENT_BYTES =
  REMOTE_CONTROL_CATALOG_RESULT_MAX_BYTES;

export const MAX_DESKTOP_INVENTORY_REQUEST_BYTES = 4 * 1024 * 1024;

export const MAX_DESKTOP_INVENTORY_DOCUMENTS_PER_REQUEST = 50;
export const MAX_DESKTOP_INVENTORY_REMOVALS_PER_REQUEST = 200;

export const MAX_DESKTOP_INVENTORY_DEVICES_PER_USER = 25;
export const MAX_DESKTOP_INVENTORY_DOCUMENTS_PER_DEVICE = 1_000;

export const MAX_DESKTOP_INVENTORY_READ_DOCUMENTS = 200;
export const MAX_DESKTOP_INVENTORY_READ_BYTES = 8 * 1024 * 1024;

export const MAX_DESKTOP_INVENTORY_CLIENT_DEVICE_ID_LENGTH = 256;
export const MAX_DESKTOP_INVENTORY_SCOPE_KEY_LENGTH = 256;
export const MAX_DESKTOP_INVENTORY_CLIENT_NAME_LENGTH = 256;

export const MAX_DESKTOP_INVENTORY_DEVICE_STATUS_REQUEST_BYTES = 4 * 1024;

export const DESKTOP_INVENTORY_PAUSED_REASONS = ['allow_incoming_off'] as const;

export type DesktopInventoryPausedReason =
  (typeof DESKTOP_INVENTORY_PAUSED_REASONS)[number];

const DESKTOP_INVENTORY_PAUSED_REASONS_SET: ReadonlySet<string> = new Set(
  DESKTOP_INVENTORY_PAUSED_REASONS,
);

export function isDesktopInventoryPausedReason(
  value: unknown,
): value is DesktopInventoryPausedReason {
  return (
    typeof value === 'string' && DESKTOP_INVENTORY_PAUSED_REASONS_SET.has(value)
  );
}

export interface DesktopInventoryUploadsPaused {
  since: string;
  reason: DesktopInventoryPausedReason;
}

export interface DesktopInventorySyncRequest {
  clientDeviceId: string;
  clientName?: string;
  documents: DesktopInventoryDocument[];
  removals?: DesktopInventoryRemoval[];
}

export interface ParsedDesktopInventoryDocument {
  kind: DesktopInventoryKind;
  scopeKey: string;
  contentHash: string;
  capturedAt: string;
  payload: Record<string, unknown>;
}

export interface ParsedDesktopInventorySyncRequest extends Omit<
  DesktopInventorySyncRequest,
  'documents' | 'removals'
> {
  documents: ParsedDesktopInventoryDocument[];
  removals: DesktopInventoryRemoval[];
}

export interface DesktopInventorySyncAcceptedDocument {
  kind: DesktopInventoryKind;
  scopeKey: string;
  contentHash: string;
  unchanged: boolean;
}

export interface DesktopInventorySyncResponse {
  accepted: DesktopInventorySyncAcceptedDocument[];
  removed: number;
}

export interface DesktopInventoryManifestEntry {
  kind: DesktopInventoryKind;
  scopeKey: string;
  contentHash: string;
}

export interface DesktopInventoryManifestResponse {
  clientDeviceId: string;
  documents: DesktopInventoryManifestEntry[];
}

export interface DesktopInventoryDeleteResponse {
  deleted: number;
}

export function isDesktopInventoryDeleteResponse(
  value: unknown,
): value is DesktopInventoryDeleteResponse {
  if (typeof value !== 'object' || value === null) return false;
  const deleted: unknown = Reflect.get(value, 'deleted');
  return (
    typeof deleted === 'number' && Number.isInteger(deleted) && deleted >= 0
  );
}

export interface DesktopInventoryDeviceSummary {
  clientDeviceId: string;
  clientName?: string;
  lastSyncedAt: string;
  uploadsPaused?: DesktopInventoryUploadsPaused;
}

export interface DesktopInventoryDeviceStatusRequest {
  clientDeviceId: string;
  uploadsPaused: boolean;
  reason?: DesktopInventoryPausedReason;
}

export interface DesktopInventoryDeviceStatusResponse {
  recorded: boolean;
  uploadsPaused: DesktopInventoryUploadsPaused | null;
}

export function isDesktopInventoryDeviceStatusResponse(
  value: unknown,
): value is DesktopInventoryDeviceStatusResponse {
  if (typeof value !== 'object' || value === null) return false;
  const recorded: unknown = Reflect.get(value, 'recorded');
  const paused: unknown = Reflect.get(value, 'uploadsPaused');
  if (typeof recorded !== 'boolean') return false;
  if (paused === null) return true;
  if (typeof paused !== 'object' || paused === undefined) return false;
  return (
    typeof Reflect.get(paused, 'since') === 'string' &&
    isDesktopInventoryPausedReason(Reflect.get(paused, 'reason'))
  );
}

export interface DesktopInventoryStoredDocument extends ParsedDesktopInventoryDocument {
  syncedAt: string;
}

export interface DesktopInventoryRelayMatch {
  relayDeviceId: string;
  clientDeviceId: string;
}

export interface DesktopInventoryReadResponse {
  device: DesktopInventoryDeviceSummary | null;
  relayMatch?: DesktopInventoryRelayMatch;
  documents: DesktopInventoryStoredDocument[];
  truncated?: boolean;
  nextCursor?: string;
}

export { stableStringify };

export type DesktopInventorySyncRequestParseResult =
  | { ok: true; request: ParsedDesktopInventorySyncRequest }
  | { ok: false; error: string };

type DocumentParseResult =
  | { ok: true; document: ParsedDesktopInventoryDocument }
  | { ok: false; error: string };

const SHA256_HEX = /^[0-9a-f]{64}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isBoundedString(value: unknown, maxLength: number): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    value.length <= maxLength
  );
}

function isCanonicalIsoTimestamp(value: string): boolean {
  const parsed = Date.parse(value);
  return !Number.isNaN(parsed) && new Date(parsed).toISOString() === value;
}

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

export function parseDesktopInventorySyncRequest(
  body: unknown,
): DesktopInventorySyncRequestParseResult {
  if (!isRecord(body)) {
    return { ok: false, error: 'Request body must be a JSON object.' };
  }
  if (
    !isBoundedString(
      body.clientDeviceId,
      MAX_DESKTOP_INVENTORY_CLIENT_DEVICE_ID_LENGTH,
    )
  ) {
    return { ok: false, error: 'clientDeviceId is required.' };
  }
  const clientDeviceId = body.clientDeviceId;
  let clientName: string | undefined;
  if (body.clientName !== undefined) {
    if (
      !isBoundedString(
        body.clientName,
        MAX_DESKTOP_INVENTORY_CLIENT_NAME_LENGTH,
      )
    ) {
      return { ok: false, error: 'clientName is invalid.' };
    }
    clientName = body.clientName;
  }
  if (!Array.isArray(body.documents)) {
    return { ok: false, error: 'documents must be an array.' };
  }
  if (body.documents.length > MAX_DESKTOP_INVENTORY_DOCUMENTS_PER_REQUEST) {
    return {
      ok: false,
      error: `At most ${MAX_DESKTOP_INVENTORY_DOCUMENTS_PER_REQUEST} documents per request.`,
    };
  }
  const documents: ParsedDesktopInventoryDocument[] = [];
  const identities = new Set<string>();
  for (let index = 0; index < body.documents.length; index += 1) {
    const candidate: unknown = body.documents[index];
    const parsed = parseDocument(candidate);
    if (!parsed.ok) {
      return { ok: false, error: `documents[${index}]: ${parsed.error}` };
    }
    const identity = `${parsed.document.kind} ${parsed.document.scopeKey}`;
    if (identities.has(identity)) {
      return {
        ok: false,
        error: `documents[${index}]: duplicate kind/scopeKey.`,
      };
    }
    identities.add(identity);
    documents.push(parsed.document);
  }
  const removals: DesktopInventoryRemoval[] = [];
  if (body.removals !== undefined) {
    if (!Array.isArray(body.removals)) {
      return { ok: false, error: 'removals must be an array.' };
    }
    if (body.removals.length > MAX_DESKTOP_INVENTORY_REMOVALS_PER_REQUEST) {
      return {
        ok: false,
        error: `At most ${MAX_DESKTOP_INVENTORY_REMOVALS_PER_REQUEST} removals per request.`,
      };
    }
    for (let index = 0; index < body.removals.length; index += 1) {
      const candidate: unknown = body.removals[index];
      if (
        !isRecord(candidate) ||
        !isDesktopInventoryKind(candidate.kind) ||
        typeof candidate.scopeKey !== 'string' ||
        !isDesktopInventoryScopeKeyValid(candidate.kind, candidate.scopeKey)
      ) {
        return { ok: false, error: `removals[${index}] is invalid.` };
      }
      const identity = `${candidate.kind} ${candidate.scopeKey}`;
      if (identities.has(identity)) {
        return {
          ok: false,
          error: `removals[${index}]: duplicate or conflicting kind/scopeKey.`,
        };
      }
      identities.add(identity);
      removals.push({ kind: candidate.kind, scopeKey: candidate.scopeKey });
    }
  }
  const request: ParsedDesktopInventorySyncRequest = {
    clientDeviceId,
    ...(clientName !== undefined ? { clientName } : {}),
    documents,
    removals,
  };
  return { ok: true, request };
}

export type DesktopInventoryDeviceStatusRequestParseResult =
  | { ok: true; request: DesktopInventoryDeviceStatusRequest }
  | { ok: false; error: string };

export function parseDesktopInventoryDeviceStatusRequest(
  body: unknown,
): DesktopInventoryDeviceStatusRequestParseResult {
  if (!isRecord(body)) {
    return { ok: false, error: 'Request body must be a JSON object.' };
  }
  if (
    !isBoundedString(
      body.clientDeviceId,
      MAX_DESKTOP_INVENTORY_CLIENT_DEVICE_ID_LENGTH,
    )
  ) {
    return { ok: false, error: 'clientDeviceId is required.' };
  }
  const clientDeviceId = body.clientDeviceId;
  if (typeof body.uploadsPaused !== 'boolean') {
    return { ok: false, error: 'uploadsPaused must be a boolean.' };
  }
  if (!body.uploadsPaused) {
    if (body.reason !== undefined) {
      return {
        ok: false,
        error: 'reason must be absent when uploadsPaused is false.',
      };
    }
    return { ok: true, request: { clientDeviceId, uploadsPaused: false } };
  }
  if (!isDesktopInventoryPausedReason(body.reason)) {
    return {
      ok: false,
      error: 'reason is required and must be a known reason.',
    };
  }
  return {
    ok: true,
    request: { clientDeviceId, uploadsPaused: true, reason: body.reason },
  };
}

function parseDocument(candidate: unknown): DocumentParseResult {
  if (!isRecord(candidate)) {
    return { ok: false, error: 'must be an object.' };
  }
  const kind = candidate.kind;
  if (!isDesktopInventoryKind(kind)) {
    return { ok: false, error: 'unknown kind.' };
  }
  const scopeKey = candidate.scopeKey;
  if (
    typeof scopeKey !== 'string' ||
    !isDesktopInventoryScopeKeyValid(kind, scopeKey)
  ) {
    return { ok: false, error: `scopeKey is invalid for kind "${kind}".` };
  }
  const contentHash = candidate.contentHash;
  if (typeof contentHash !== 'string' || !SHA256_HEX.test(contentHash)) {
    return { ok: false, error: 'contentHash must be lowercase SHA-256 hex.' };
  }
  const capturedAt = candidate.capturedAt;
  if (typeof capturedAt !== 'string' || !isCanonicalIsoTimestamp(capturedAt)) {
    return {
      ok: false,
      error: 'capturedAt must be a canonical ISO-8601 UTC timestamp.',
    };
  }
  const payload = candidate.payload;
  if (!isRecord(payload)) {
    return { ok: false, error: 'payload must be an object.' };
  }
  if (
    utf8ByteLength(JSON.stringify(payload)) >
    MAX_DESKTOP_INVENTORY_DOCUMENT_BYTES
  ) {
    return { ok: false, error: 'payload exceeds the document budget.' };
  }
  return {
    ok: true,
    document: { kind, scopeKey, contentHash, capturedAt, payload },
  };
}
