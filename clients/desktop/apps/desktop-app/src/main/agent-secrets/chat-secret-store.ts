import { createHash } from 'node:crypto';
import {
  appendFile,
  lstat,
  mkdir,
  readFile,
  readdir,
  rm,
} from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { isStorageOutcomeUnknownError } from '@canopy/core-runtime/storage';
import { readPendingRevocations } from '@canopy/core-runtime/node/chat/archive-effects';
import {
  addSecretToGroups,
  isChatSecretScope,
  isInsideFolder,
  namesOfSecretFile,
  parseChatSecretStore,
  secretFileStagedAs,
  type ChatSecretScope,
} from '@canopy/core-runtime/node/agent/secrets';
import type {
  AgentSecretGuardSnapshot,
  ExecutionSecretBinding,
} from '@canopy/protocol/canopy-core';
import {
  AGENT_SECRET_NAME_PATTERN,
  AGENT_SECRET_REDACTION_MIN_LENGTH,
  AGENT_SECRET_VALUE_MAX_LENGTH,
} from '@canopy/protocol/agent-secrets';
import { syncDirectory, writeFileAtomically } from '../lib/atomic-file';
import { isMissingFileError } from '../lib/fs-utils';
import { logMainProcessWarn } from '../lib/main-process-logging';
import {
  getDataDir,
  getAgentChatSecretsFilePath,
  getAgentSecretAuditFilePath,
} from '../lib/paths';
import { getSecretStoragePolicy } from '../lib/secure-storage-policy';
import { isRecord } from '../lib/type-guards';
import { storedSecretRef } from '../lib/stored-secrets';
import { reportContainedFailure } from '../observability/contained-failure-reporter';
import { STANDALONE_CHAT_PROJECT_ID } from '@canopy/desktop-shared/types';
import { getWorkspaceType } from '../lib/workspace-registry';

export const CHAT_SECRET_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const CHAT_SECRET_FAMILY = 'agent.chat';

export type { ChatSecretScope };

interface StoredEntry {
  ciphertext?: string;
  memoryValue?: string;
  createdAt: number;
  expiresAt: number;
  lastUsedAt?: number;
}

interface ChatRecord {
  scope: ChatSecretScope;
  afterCloses?: string[];
  secrets: Map<string, StoredEntry>;
  retired: Array<{ name: string; entry: StoredEntry }>;
}

export const CHAT_SECRET_MAX_RETIRED = 1024;

export class ChatSecretValuesUnreadableError extends Error {
  constructor() {
    super('A chat secret value could not be read back.');
    this.name = 'ChatSecretValuesUnreadableError';
  }
}

interface SecretFileRecord {
  scope: ChatSecretScope;
  values: Array<{ name: string; entry: StoredEntry }>;
  goneAt?: number;
  lost?: boolean;
}

export const SECRET_FILE_MAX_VALUES = 1024;

export class SecretFileValuesUnavailableError extends Error {
  constructor() {
    super("A secrets file's values could not be read.");
    this.name = 'SecretFileValuesUnavailableError';
  }
}

export class SecretFileValuesLostError extends SecretFileValuesUnavailableError {
  constructor() {
    super();
    this.name = 'SecretFileValuesLostError';
  }
}

export class SecretFileFullError extends Error {
  constructor() {
    super('This secrets file has been given too many different values.');
    this.name = 'SecretFileFullError';
  }
}

interface PersistedFile {
  version: 1;
  chats: Array<{
    scope: ChatSecretScope;
    afterCloses?: string[];
    secrets: Record<
      string,
      {
        ciphertext: string;
        createdAt: number;
        expiresAt: number;
        lastUsedAt?: number;
      }
    >;
    retired?: Array<{
      name: string;
      ciphertext: string;
      createdAt: number;
      expiresAt: number;
    }>;
  }>;
  files?: Array<{
    path: string;
    scope: ChatSecretScope;
    values: Array<{ name: string; ciphertext?: string; expiresAt?: number }>;
    goneAt?: number;
    lost?: boolean;
  }>;
}

export type AgentSecretAuditEvent =
  | 'requested'
  | 'provided'
  | 'declined'
  | 'expired'
  | 'revoked'
  | 'used';

export interface ChatSecretSummary {
  readonly name: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly lastUsedAt?: number;
  readonly storage: 'encrypted' | 'session';
  readonly serial: number;
}

export type ChatSecretChange = 'values' | 'usage' | 'redaction';

export type ChatSecretGuardState = Pick<
  AgentSecretGuardSnapshot,
  'revision' | 'readable' | 'values' | 'blocked' | 'files'
>;

export type ChatSecretGuardGate = (
  state: ChatSecretGuardState,
) => Promise<unknown>;

export type ChatSecretListener = (
  scope: ChatSecretScope,
  change: ChatSecretChange,
) => void;

export interface AgentSecretAuditEntry {
  event: AgentSecretAuditEvent;
  scope: ChatSecretScope;
  names: readonly string[];
  sources?: Readonly<Record<string, 'entered' | 'chat'>>;
  reason?: string;
  tool?: 'RequestSecrets' | 'RunWithSecrets' | 'WriteSecretsFile';
  commandDigest?: string;
  path?: string;
  answeredFrom?: 'browser' | 'mobile';
}

function readUtf8(path: string): Promise<string> {
  return readFile(path, 'utf8');
}

function chatKey(scope: ChatSecretScope): string {
  return [scope.projectId, scope.worktreeId, scope.chatId].join('\0');
}

function replacementKey(
  scope: ChatSecretScope,
  name: string,
  entry: StoredEntry,
): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        scope.projectId,
        scope.worktreeId,
        scope.chatId,
        name,
        entry.ciphertext,
        entry.createdAt,
        entry.expiresAt,
      ]),
    )
    .digest('hex');
}

export function chatSecretRecord(scope: ChatSecretScope): string {
  return createHash('sha256')
    .update(`canopy.agent-chat-secrets.v1\0${chatKey(scope)}`)
    .digest('base64url');
}

async function fileIsGone(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return false;
  } catch (error) {
    return (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      (error.code === 'ENOENT' || error.code === 'ENOTDIR')
    );
  }
}

const STALE_STAGING_MS = 10 * 60 * 1000;

const FORGOTTEN_FILE_VERSION = 1;

const DAMAGED_STORE_LOSS_SCOPE: ChatSecretScope = {
  projectId: 'agent-secrets',
  worktreeId: 'damaged-store',
  chatId: 'lost-values',
};

function checkoutProjectId(scope: ChatSecretScope): string {
  return scope.projectId === STANDALONE_CHAT_PROJECT_ID
    ? scope.worktreeId
    : scope.projectId;
}

function sameCheckout(a: ChatSecretScope, b: ChatSecretScope): boolean {
  const projectId = checkoutProjectId(b);
  if (checkoutProjectId(a) !== projectId) return false;
  if (a.worktreeId === b.worktreeId) return true;
  const type = getWorkspaceType(projectId);
  return type !== 'single-repo' && type !== 'multi-repo';
}

export class ChatSecretStore {
  private folderEntrySynced = false;
  private evidenceUnreadable = false;
  private readonly damagedEvidence = new Map<string, unknown>();
  private replacements = new Map<string, string[]>();
  private readonly chats = new Map<string, ChatRecord>();
  private loaded: Promise<void> | null = null;
  private readonly pendingRevocations = new Set<() => unknown>();
  private readonly replaced = new WeakMap<StoredEntry, StoredEntry>();
  private readonly refused = new WeakSet<StoredEntry>();
  private loadSettled = false;
  private damaged = false;
  private readonly secretFiles = new Map<string, SecretFileRecord>();
  private readonly forgotten = new Map<
    string,
    { scope: ChatSecretScope; at: number; files?: readonly string[] }
  >();
  private forgottenUnreadable = false;
  private hadStoreFile = false;
  private readonly volatile = new Map<string, ChatSecretScope>();
  private readonly writingSecretFiles = new Map<string, number>();
  private readonly decrypted = new WeakMap<StoredEntry, string>();
  private queue: Promise<unknown> = Promise.resolve();
  private readonly listeners = new Set<ChatSecretListener>();
  private readonly revisions = new Map<string, number>();
  private readonly expiryNoticed = new WeakSet<StoredEntry>();
  private readonly serials = new WeakMap<StoredEntry, number>();
  private nextSerial = 1;
  private expiryTimer: NodeJS.Timeout | null = null;
  private guardGate: ChatSecretGuardGate | null = null;
  private guardRevision = 0;

  constructor(
    private readonly options: {
      filePath?: () => string;
      dataRoot?: () => string;
      auditFilePath?: () => string;
      now?: () => number;
      readFile?: (path: string) => Promise<string>;
      encryption?: {
        available(): boolean;
        encrypt(text: string): Buffer;
        decrypt(ciphertext: Buffer): string;
      };
    } = {},
  ) {}

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private encryption(): {
    available(): boolean;
    encrypt(text: string): Buffer;
    decrypt(ciphertext: Buffer): string;
  } {
    if (this.options.encryption) return this.options.encryption;
    const policy = getSecretStoragePolicy();
    return {
      available: (): boolean => {
        try {
          return policy.isWriteAvailable();
        } catch {
          return false;
        }
      },
      encrypt: (text) => policy.encrypt(text),
      decrypt: (ciphertext) => policy.decrypt(ciphertext),
    };
  }

  private filePath(): string {
    return (this.options.filePath ?? getAgentChatSecretsFilePath)();
  }

  isLoaded(): boolean {
    return this.loadSettled;
  }

  storageMode(): 'encrypted' | 'session' {
    return this.encryption().available() ? 'encrypted' : 'session';
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation, operation);
    this.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private load(): Promise<void> {
    this.loaded ??= this.read().then(
      () => {
        this.loadSettled = true;
      },
      (error: unknown) => {
        this.loaded = null;
        this.chats.clear();
        this.secretFiles.clear();
        this.forgotten.clear();
        this.forgottenUnreadable = false;
        this.damaged = false;
        throw error;
      },
    );
    return this.loaded;
  }

  private async read(): Promise<void> {
    await this.readForgotten();
    let raw: string;
    try {
      raw = await (this.options.readFile ?? readUtf8)(this.filePath());
    } catch (error) {
      if (isMissingFileError(error)) {
        await this.restoreReplacementEvidence();
        if (await this.readLostRegistrations()) {
          logMainProcessWarn('[agent-secrets] Chat secrets file is missing');
          this.damaged = true;
          await this.repairLostStore();
        }
        return;
      }
      logMainProcessWarn('[agent-secrets] Could not read chat secrets');
      throw error;
    }
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      logMainProcessWarn('[agent-secrets] Chat secrets file is damaged');
      this.damaged = true;
      await this.restoreReplacementEvidence();
      await this.readLostRegistrations();
      return;
    }
    const content = parseChatSecretStore(value);
    if (content === 'unknown-format') {
      logMainProcessWarn(
        '[agent-secrets] Chat secrets file has an unknown format',
      );
      throw new Error('Unknown chat secrets file format');
    }
    if (content === 'bad-record') {
      logMainProcessWarn('[agent-secrets] Chat secrets file has a bad record');
      throw new Error('Unreadable chat secrets record');
    }
    for (const chat of content.chats)
      if (chat.secrets.size || chat.retired.length)
        this.chats.set(chatKey(chat.scope), chat);
    for (const { path, values, ...record } of content.files)
      if (values.length || record.lost)
        this.secretFiles.set(path, {
          ...record,
          values: values.map(
            ({ name, expiresAt = Number.POSITIVE_INFINITY, ...kept }) => ({
              name,
              entry: { ...kept, createdAt: 0, expiresAt },
            }),
          ),
        });
    await this.restoreReplacementEvidence();
    this.hadStoreFile = true;
    for (const revoke of this.pendingRevocations) revoke();
    this.pendingRevocations.clear();
    this.scheduleExpiryNotice();
  }

  private async repairLostStore(): Promise<void> {
    try {
      if (this.forgottenUnreadable)
        throw new Error('Unreadable record of lost chat secrets');
      await this.persist();
    } catch (error) {
      logMainProcessWarn(
        '[agent-secrets] Could not repair the missing chat secrets file',
      );
      reportContainedFailure('agent-secrets.lost-store-repair', error);
    }
  }

  private registrationsPath(): string {
    return join(dirname(this.filePath()), 'secret-file-paths.json');
  }

  private async writeForgotten(): Promise<void> {
    if (this.forgottenUnreadable) return;
    const at = this.now();
    if (this.damaged) this.noteForgotten(DAMAGED_STORE_LOSS_SCOPE, at);
    for (const [key, scope] of [...this.volatile])
      if (!this.holdsMemoryValue(key)) {
        this.volatile.delete(key);
        if (!this.forgotten.has(key)) this.noteForgotten(scope, at);
      }
    if (!this.forgotten.size && !this.volatile.size) return;
    const records = [
      ...this.forgotten.values(),
      ...[...this.volatile.values()].map((scope) => ({
        scope,
        at,
        memory: true,
      })),
    ];
    const folder = dirname(this.filePath());
    const created = await mkdir(folder, { recursive: true, mode: 0o700 });
    if (created)
      for (let at = dirname(folder); at !== dirname(created); at = dirname(at))
        await syncDirectory(dirname(at));
    await syncDirectory(dirname(folder));
    await writeFileAtomically(
      this.forgottenPath(),
      `${JSON.stringify({
        version: FORGOTTEN_FILE_VERSION,
        datedLosses: true,
        records,
      })}\n`,
      { encoding: 'utf8', mode: 0o600, durable: true },
    );
  }

  private holdsMemoryValue(key: string): boolean {
    const chat = this.chats.get(key);
    return (
      chat !== undefined &&
      ([...chat.secrets.values()].some((e) => e.memoryValue !== undefined) ||
        chat.retired.some(({ entry }) => entry.memoryValue !== undefined))
    );
  }

  private forgottenPath(): string {
    return join(dirname(this.filePath()), 'chat-secrets-forgotten.json');
  }

  private async readForgotten(): Promise<void> {
    let raw: string;
    try {
      raw = await (this.options.readFile ?? readUtf8)(this.forgottenPath());
    } catch (error) {
      if (isMissingFileError(error)) return;
      throw error;
    }
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      value = null;
    }
    const items =
      isRecord(value) &&
      value.version === FORGOTTEN_FILE_VERSION &&
      Array.isArray(value.records)
        ? value.records
        : null;
    if (!items) this.forgottenUnreadable = true;
    const migrating = isRecord(value) && value.datedLosses !== true;
    let redated = false;
    for (const item of items ?? [])
      if (
        isRecord(item) &&
        isChatSecretScope(item.scope) &&
        typeof item.at === 'number'
      ) {
        const redate = migrating || item.memory === true;
        redated ||= redate;
        const at = redate ? this.now() : item.at;
        this.noteForgotten(item.scope, at);
        const goneFiles: unknown[] = Array.isArray(item.files)
          ? item.files
          : [];
        for (const file of goneFiles)
          if (typeof file === 'string')
            this.noteForgotten(item.scope, at, file);
      } else this.forgottenUnreadable = true;
    if (redated && !this.forgottenUnreadable)
      try {
        await this.writeForgotten();
      } catch {}
  }

  private async readLostRegistrations(): Promise<boolean> {
    let raw: string;
    try {
      raw = await (this.options.readFile ?? readUtf8)(this.registrationsPath());
    } catch (error) {
      if (isMissingFileError(error)) return false;
      logMainProcessWarn('[agent-secrets] Could not read secrets file paths');
      throw error;
    }
    const parsed: unknown = JSON.parse(raw);
    if (
      !isRecord(parsed) ||
      parsed.version !== 1 ||
      !Array.isArray(parsed.files)
    )
      throw new Error('Unknown secrets file paths format');
    const files: unknown[] = parsed.files;
    for (const item of files) {
      if (
        !isRecord(item) ||
        typeof item.path !== 'string' ||
        !isAbsolute(item.path) ||
        !isChatSecretScope(item.scope)
      )
        throw new Error('Unreadable secrets file paths record');
      this.secretFiles.set(item.path, {
        scope: {
          projectId: item.scope.projectId,
          worktreeId: item.scope.worktreeId,
          chatId: item.scope.chatId,
        },
        values: [],
        lost: true,
      });
    }
    return true;
  }

  isDamaged(): boolean {
    return this.damaged;
  }

  valuesForgotten(scope: ChatSecretScope): boolean {
    const key = chatKey(scope);
    const now = this.now();
    return (
      this.forgottenUnreadable ||
      this.forgotten.has(key) ||
      (this.chats.get(key)?.retired.some((r) => r.entry.expiresAt <= now) ??
        false)
    );
  }

  pairedValuesForgotten(chat: {
    readonly chatIds: readonly string[];
    readonly createdAt: number;
    readonly copied: boolean;
  }): boolean {
    if (this.forgottenUnreadable) return true;
    const ids = new Set(chat.chatIds);
    const now = this.now();
    const storeLossKey = chatKey(DAMAGED_STORE_LOSS_SCOPE);
    for (const [key, { scope, at }] of this.forgotten)
      if (
        key === storeLossKey
          ? chat.copied || !(chat.createdAt > at)
          : ids.has(scope.chatId)
      )
        return true;
    return [...this.chats.values()].some(
      ({ scope, retired }) =>
        ids.has(scope.chatId) &&
        retired.some(({ entry }) => entry.expiresAt <= now),
    );
  }

  suggestionValuesForgotten(chat: ChatSecretScope): boolean {
    if (this.valuesForgotten(chat)) return true;
    const now = this.now();
    const reaches = (scope: ChatSecretScope): boolean =>
      scope.chatId === chat.chatId || sameCheckout(scope, chat);
    const storeLossKey = chatKey(DAMAGED_STORE_LOSS_SCOPE);
    for (const [key, { scope, at }] of this.forgotten)
      if (
        at >= now - CHAT_SECRET_TTL_MS &&
        (key === storeLossKey || reaches(scope))
      )
        return true;
    for (const record of this.chats.values())
      if (
        reaches(record.scope) &&
        record.retired.some((r) => r.entry.expiresAt <= now)
      )
        return true;
    return false;
  }

  private async noteDamageRepaired(): Promise<void> {
    if (this.damaged) await this.writeForgotten();
  }

  private noteForgotten(
    scope: ChatSecretScope,
    at: number,
    goneFile?: string,
  ): void {
    const key = chatKey(scope);
    const known = this.forgotten.get(key);
    const files = new Set(known?.files);
    if (goneFile !== undefined) files.add(goneFile);
    this.forgotten.set(key, {
      scope: {
        projectId: scope.projectId,
        worktreeId: scope.worktreeId,
        chatId: scope.chatId,
      },
      at: Math.max(known?.at ?? at, at),
      ...(files.size ? { files: [...files] } : {}),
    });
  }

  hasUnredactableValues(): boolean {
    for (const record of this.secretFiles.values())
      if (record.lost === true) return true;
    return this.viewRedactionGroups({ strict: false }).some((group) =>
      Object.values(group).some(
        (value) => value.length < AGENT_SECRET_REDACTION_MIN_LENGTH,
      ),
    );
  }

  secretFileValuesLost(absolutePath: string): boolean {
    const recorded = this.recordedPathFor(absolutePath);
    return (
      recorded !== undefined && this.secretFiles.get(recorded)?.lost === true
    );
  }

  private evidencePath(): string {
    return join(dirname(this.filePath()), 'chat-secret-replacements.json');
  }

  private encryptedKeys(chat: ChatRecord): string[] {
    return [
      ...chat.secrets,
      ...chat.retired.map(({ name, entry }) => [name, entry] as const),
    ].flatMap(([name, entry]) =>
      entry.ciphertext === undefined
        ? []
        : [replacementKey(chat.scope, name, entry)],
    );
  }

  private async restoreReplacementEvidence(): Promise<void> {
    this.replacements.clear();
    this.damagedEvidence.clear();
    this.evidenceUnreadable = false;
    let entries: Record<string, unknown>;
    try {
      const value: unknown = JSON.parse(await readUtf8(this.evidencePath()));
      if (!isRecord(value) || value.version !== 1 || !isRecord(value.entries))
        throw new Error('Unreadable secret replacement evidence');
      entries = value.entries;
    } catch (error) {
      if (isMissingFileError(error)) return;
      this.evidenceUnreadable = true;
      logMainProcessWarn(
        '[agent-secrets] Preserve damaged replacement evidence for support',
      );
      return;
    }
    for (const chat of this.chats.values()) {
      const keys = this.encryptedKeys(chat);
      for (const key of keys) {
        const ids = entries[key];
        if (ids === undefined) continue;
        if (
          !Array.isArray(ids) ||
          !ids.length ||
          !ids.every(
            (id: unknown): id is string =>
              typeof id === 'string' && id.length > 0,
          )
        ) {
          this.damagedEvidence.set(key, ids);
          continue;
        }
        this.replacements.set(key, ids);
      }
      const ids = this.replacements.get(keys[0]);
      if (!chat.afterCloses && ids)
        chat.afterCloses = ids.filter((id) =>
          keys.every((key) => this.replacements.get(key)?.includes(id)),
        );
    }
  }

  private async stageReplacementEvidence(): Promise<Map<string, string[]>> {
    const next = new Map<string, string[]>();
    if (this.evidenceUnreadable) return next;
    for (const chat of this.chats.values()) {
      if (!chat.afterCloses?.length && !this.replacements.size) continue;
      for (const key of this.encryptedKeys(chat)) {
        if (this.damagedEvidence.has(key)) continue;
        const ids = chat.afterCloses?.length
          ? chat.afterCloses
          : this.replacements.get(key);
        if (ids?.length) next.set(key, ids);
      }
    }
    if (
      next.size &&
      [...next].some(([key, ids]) => this.replacements.get(key) !== ids)
    )
      await writeFileAtomically(
        this.evidencePath(),
        JSON.stringify({
          version: 1,
          entries: Object.fromEntries([
            ...this.replacements,
            ...next,
            ...this.damagedEvidence,
          ]),
        }),
        { encoding: 'utf8', mode: 0o600, durable: true },
      );
    return next;
  }

  private async persist(encryptedPut = false): Promise<void> {
    const file: PersistedFile = { version: 1, chats: [] };
    for (const chat of this.chats.values()) {
      const secrets: PersistedFile['chats'][number]['secrets'] = {};
      for (const [name, entry] of chat.secrets) {
        if (entry.ciphertext === undefined) continue;
        secrets[name] = {
          ciphertext: entry.ciphertext,
          createdAt: entry.createdAt,
          expiresAt: entry.expiresAt,
          ...(entry.lastUsedAt !== undefined
            ? { lastUsedAt: entry.lastUsedAt }
            : {}),
        };
      }
      const retired: NonNullable<PersistedFile['chats'][number]['retired']> =
        [];
      for (const { name, entry } of chat.retired)
        if (entry.ciphertext !== undefined)
          retired.push({
            name,
            ciphertext: entry.ciphertext,
            createdAt: entry.createdAt,
            expiresAt: entry.expiresAt,
          });
      if (Object.keys(secrets).length || retired.length)
        file.chats.push({
          scope: chat.scope,
          ...(chat.afterCloses?.length && { afterCloses: chat.afterCloses }),
          secrets,
          ...(retired.length ? { retired } : {}),
        });
    }
    const files: NonNullable<PersistedFile['files']> = [];
    for (const [path, record] of this.secretFiles) {
      const values = record.values.map(({ name, entry }) => ({
        name,
        ...(entry.ciphertext !== undefined
          ? { ciphertext: entry.ciphertext }
          : {}),
        ...(Number.isFinite(entry.expiresAt)
          ? { expiresAt: entry.expiresAt }
          : {}),
      }));
      if (values.length || record.lost)
        files.push({
          path,
          scope: record.scope,
          values,
          ...(record.goneAt !== undefined ? { goneAt: record.goneAt } : {}),
          ...(record.lost ? { lost: true } : {}),
        });
    }
    if (files.length) file.files = files;
    const path = this.filePath();
    const registrations = this.registrationsPath();
    await this.writeForgotten();
    const folder = dirname(path);
    const created = await mkdir(folder, { recursive: true, mode: 0o700 });
    if (created) this.folderEntrySynced = false;
    if (!this.folderEntrySynced) {
      await syncDirectory(dirname(folder));
      this.folderEntrySynced = true;
    }
    if (!file.chats.length && !files.length) {
      await rm(path, { force: true });
      await rm(registrations, { force: true });
      this.hadStoreFile = false;
      await syncDirectory(folder);
      this.replacements.clear();
      return;
    }
    const nothingSaved =
      !this.hadStoreFile &&
      !files.length &&
      (await fileIsGone(registrations)) &&
      (await fileIsGone(path));
    let staged = nothingSaved
      ? await this.stageReplacementEvidence()
      : undefined;
    await writeFileAtomically(
      registrations,
      `${JSON.stringify({
        version: 1,
        files: files.map(({ path: filePath, scope }) => ({
          path: filePath,
          scope,
        })),
      })}\n`,
      { encoding: 'utf8', mode: 0o600 },
    );
    staged ??= await this.stageReplacementEvidence();
    try {
      await writeFileAtomically(path, `${JSON.stringify(file)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
        durable: true,
      });
    } catch (error) {
      if (nothingSaved && (await fileIsGone(path))) {
        try {
          await rm(registrations, { force: true });
          await syncDirectory(folder);
        } catch (undoError) {
          logMainProcessWarn('[agent-secrets] Could not undo a failed save');
          reportContainedFailure('agent-secrets.failed-save-undo', undoError);
        }
      }
      if (!encryptedPut || !isStorageOutcomeUnknownError(error)) throw error;
      try {
        await syncDirectory(folder);
      } catch {
        logMainProcessWarn(
          '[agent-secrets] Installed secret save may be lost on power loss',
        );
      }
    }
    this.replacements = staged;
    this.hadStoreFile = true;
  }

  private live(scope: ChatSecretScope): Map<string, StoredEntry> | undefined {
    const chat = this.chats.get(chatKey(scope));
    if (!chat) return undefined;
    const now = this.now();
    return new Map(
      [...chat.secrets].filter(([, entry]) => entry.expiresAt > now),
    );
  }

  private dropIfEmpty(key: string, chat: ChatRecord): void {
    if (!chat.secrets.size && !chat.retired.length) this.chats.delete(key);
  }

  private retire(chat: ChatRecord, name: string, entry: StoredEntry): void {
    if (entry.expiresAt <= this.now())
      return this.noteForgotten(chat.scope, this.now());
    if (!chat.retired.some((item) => item.entry === entry))
      chat.retired.push({ name, entry });
  }

  private async fences(
    scope: ChatSecretScope,
    saving = false,
  ): Promise<{ ids: string[]; uncertain: boolean }> {
    const { pending, blocks } = await readPendingRevocations(
      (this.options.dataRoot ?? getDataDir)(),
      saving ? syncDirectory : undefined,
    );
    const key = chatKey(scope);
    const ids: string[] = [];
    let uncertain = blocks(scope);
    for (const entry of pending) {
      if (!entry.closeId || chatKey(entry) !== key) continue;
      if (entry.committed) ids.push(entry.closeId);
      else uncertain = true;
    }
    const chat = this.chats.get(key);
    if (ids.length && this.evidenceUnreadable) uncertain = true;
    if (
      chat &&
      ids.length &&
      (this.replacements.size || this.damagedEvidence.size)
    ) {
      const keys = this.encryptedKeys(chat);
      if (keys.some((key) => this.damagedEvidence.has(key))) uncertain = true;
      if (
        ids.some(
          (id) =>
            !chat.afterCloses?.includes(id) &&
            keys.some((k) => this.replacements.get(k)?.includes(id)),
        )
      )
        uncertain = true;
    }
    return { ids, uncertain };
  }

  private async closesBefore(
    scope: ChatSecretScope,
    submittedAt: number,
  ): Promise<ReadonlySet<string>> {
    const { pending } = await readPendingRevocations(
      (this.options.dataRoot ?? getDataDir)(),
    );
    const readAt = this.now();
    const key = chatKey(scope);
    return new Set(
      pending.flatMap(({ closeId, committed, cutoffMs, ...target }) =>
        closeId &&
        committed &&
        chatKey(target) === key &&
        !(
          cutoffMs !== undefined &&
          cutoffMs >= submittedAt &&
          cutoffMs <= readAt
        )
          ? [closeId]
          : [],
      ),
    );
  }

  private async readable(
    scope: ChatSecretScope,
  ): Promise<Map<string, StoredEntry> | undefined> {
    const chat = this.chats.get(chatKey(scope));
    if (!chat) return undefined;
    const { ids, uncertain } = await this.fences(scope);
    if (uncertain || ids.some((id) => !chat.afterCloses?.includes(id)))
      return undefined;
    return this.live(scope);
  }

  heldNames(
    scope: ChatSecretScope,
    names: readonly string[],
  ): Promise<string[]> {
    return this.enqueue(async () => {
      await this.load();
      const secrets = await this.readable(scope);
      return names.filter((name) => secrets?.has(name) === true);
    });
  }

  sessionOnlyNames(
    scope: ChatSecretScope,
    names: readonly string[],
  ): Promise<string[]> {
    return this.enqueue(async () => {
      await this.load();
      const secrets = await this.readable(scope);
      return names.filter(
        (name) => secrets?.get(name)?.memoryValue !== undefined,
      );
    });
  }

  holdsEncrypted(
    scope: ChatSecretScope,
    values: ReadonlyArray<{ name: string; value: string }>,
  ): Promise<boolean> {
    return this.enqueue(async () => {
      await this.load();
      const secrets = await this.readable(scope);
      return values.every(({ name, value }) => {
        const entry = secrets?.get(name);
        return (
          entry !== undefined &&
          entry.ciphertext !== undefined &&
          this.plaintext(entry) === value
        );
      });
    });
  }

  listNames(scope: ChatSecretScope): Promise<string[]> {
    return this.enqueue(async () => {
      await this.load();
      return [...((await this.readable(scope))?.keys() ?? [])].sort();
    });
  }

  describe(
    scope: ChatSecretScope,
    strict = false,
  ): Promise<ChatSecretSummary[]> {
    return this.enqueue(async () => {
      await this.load();
      const entries = await this.readable(scope);
      if (strict && !entries && this.chats.has(chatKey(scope)))
        throw new Error('This chat’s saved secrets are unavailable.');
      return [...(entries ?? [])]
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([name, entry]) => ({
          name,
          createdAt: entry.createdAt,
          expiresAt: entry.expiresAt,
          ...(entry.lastUsedAt !== undefined
            ? { lastUsedAt: entry.lastUsedAt }
            : {}),
          storage: entry.ciphertext === undefined ? 'session' : 'encrypted',
          serial: this.serialOf(entry),
        }));
    });
  }

  private serialOf(entry: StoredEntry): number {
    let serial = this.serials.get(entry);
    if (serial === undefined) {
      serial = this.nextSerial;
      this.nextSerial += 1;
      this.serials.set(entry, serial);
    }
    return serial;
  }

  private recordUse(chat: ChatRecord, entries: readonly StoredEntry[]): void {
    if (!entries.length) return;
    const now = this.now();
    for (const entry of entries) entry.lastUsedAt = now;
    this.notify(chat.scope, 'usage');
    void this.enqueue(() =>
      this.persist().catch(() => {
        logMainProcessWarn('[agent-secrets] Could not record a last use');
      }),
    );
  }

  noticeExpired(): void {
    const now = this.now();
    for (const chat of this.chats.values()) {
      let expired = false;
      for (const entry of chat.secrets.values()) {
        if (entry.expiresAt > now || this.expiryNoticed.has(entry)) continue;
        this.expiryNoticed.add(entry);
        expired = true;
      }
      if (expired) this.notify(chat.scope, 'values');
    }
    this.scheduleExpiryNotice();
  }

  private scheduleExpiryNotice(): void {
    if (this.expiryTimer) clearTimeout(this.expiryTimer);
    this.expiryTimer = null;
    const now = this.now();
    let next = Infinity;
    for (const chat of this.chats.values())
      for (const entry of chat.secrets.values())
        if (!this.expiryNoticed.has(entry) && entry.expiresAt < next)
          next = entry.expiresAt;
    if (next === Infinity) return;
    const delay = Math.min(Math.max(next - now, 0) + 50, 2 ** 31 - 1);
    this.expiryTimer = setTimeout(() => {
      this.expiryTimer = null;
      this.noticeExpired();
    }, delay);
    this.expiryTimer.unref?.();
  }

  setGuardGate(gate: ChatSecretGuardGate | null): void {
    this.guardGate = gate;
  }

  guardState(): Promise<ChatSecretGuardState> {
    return this.enqueue(async () => {
      try {
        await this.load();
      } catch {
        this.guardRevision += 1;
        return {
          revision: this.guardRevision,
          readable: false,
          values: [],
          blocked: [],
          files: [],
        };
      }
      return this.currentGuardState();
    });
  }

  private currentGuardState(): ChatSecretGuardState {
    const now = this.now();
    const values = new Map<string, { name: string; value: string }>();
    const blocked: ChatSecretGuardState['blocked'] = [];
    const add = (
      scope: ChatSecretScope,
      name: string,
      entry: StoredEntry,
      path?: string,
    ): void => {
      const value = this.plaintext(entry);
      if (value !== undefined) values.set(`${name}\0${value}`, { name, value });
      else block(scope, path);
    };
    const block = (scope: ChatSecretScope, path?: string): void => {
      const { projectId, worktreeId } = scope;
      if (
        !blocked.some(
          (known) =>
            known.projectId === projectId &&
            known.worktreeId === worktreeId &&
            known.path === path,
        )
      )
        blocked.push({
          projectId,
          worktreeId,
          ...(path !== undefined && { path }),
        });
    };
    for (const chat of this.chats.values()) {
      for (const [name, entry] of chat.secrets) add(chat.scope, name, entry);
      for (const { name, entry } of chat.retired)
        if (entry.expiresAt > now) add(chat.scope, name, entry);
    }
    for (const [path, record] of this.secretFiles) {
      if (record.lost === true) block(record.scope, path);
      for (const { name, entry } of record.values)
        add(record.scope, name, entry, path);
    }
    this.guardRevision += 1;
    return {
      revision: this.guardRevision,
      readable: true,
      values: [...values.values()],
      blocked,
      files: [...this.secretFiles.keys()].filter((path) =>
        this.isSecretFile(path),
      ),
    };
  }

  private async tellGuard(): Promise<void> {
    await this.guardGate?.(this.currentGuardState());
  }

  valuesRevision(scope: ChatSecretScope): number {
    return this.revisions.get(chatKey(scope)) ?? 0;
  }

  subscribe(listener: ChatSecretListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(scope: ChatSecretScope, change: ChatSecretChange): void {
    if (change === 'values') {
      const key = chatKey(scope);
      this.revisions.set(key, (this.revisions.get(key) ?? 0) + 1);
      this.scheduleExpiryNotice();
    }
    for (const listener of [...this.listeners]) {
      try {
        listener(scope, change);
      } catch {
        logMainProcessWarn('[agent-secrets] A chat secret listener failed');
      }
    }
  }

  put(
    scope: ChatSecretScope,
    values: Readonly<Record<string, string>>,
    options: { sessionOnly?: boolean } = {},
  ): Promise<() => Promise<void>> {
    const now = this.now();
    const closesBefore = this.closesBefore(scope, now);
    closesBefore.catch(() => undefined);
    return this.enqueue(async () => {
      await this.load();
      const entries = Object.entries(values);
      for (const [name, value] of entries) {
        if (!AGENT_SECRET_NAME_PATTERN.test(name))
          throw new Error('Invalid secret name');
        if (
          value.trim().length === 0 ||
          value.length > AGENT_SECRET_VALUE_MAX_LENGTH
        )
          throw new Error('Invalid secret value');
      }
      const noop = (): Promise<void> => Promise.resolve();
      if (!entries.length) return noop;
      const encryption = this.encryption();
      const encrypted = options.sessionOnly !== true && encryption.available();
      const prepared = entries.map(([name, value]): [string, StoredEntry] => [
        name,
        encrypted
          ? {
              ciphertext: encryption.encrypt(value).toString('base64'),
              createdAt: now,
              expiresAt: now + CHAT_SECRET_TTL_MS,
            }
          : {
              memoryValue: value,
              createdAt: now,
              expiresAt: now + CHAT_SECRET_TTL_MS,
            },
      ]);
      const key = chatKey(scope);
      const { ids, uncertain } = await this.fences(scope, true);
      if (uncertain)
        throw new Error('This chat is closing. Try again after it reopens.');
      const known = await closesBefore;
      if (ids.some((id) => !known.has(id)))
        throw new Error('This chat was closed. Give the secret again.');
      const prior = this.chats.get(key);
      if (ids.some((id) => !prior?.afterCloses?.includes(id))) {
        this.erase(scope, Infinity);
        await this.persist();
      }
      const chat: ChatRecord = this.chats.get(key) ?? {
        scope: {
          projectId: scope.projectId,
          worktreeId: scope.worktreeId,
          chatId: scope.chatId,
        },
        secrets: new Map<string, StoredEntry>(),
        retired: [],
      };
      chat.afterCloses = ids;
      const previous = new Map(chat.secrets);
      const previousRetired = [...chat.retired];
      for (const [name, entry] of prepared) {
        const earlier = previous.get(name);
        if (earlier) {
          this.replaced.set(entry, earlier);
          this.retire(chat, name, earlier);
        }
        chat.secrets.set(name, entry);
      }
      if (chat.retired.length > CHAT_SECRET_MAX_RETIRED) {
        chat.retired.splice(0, chat.retired.length, ...previousRetired);
        chat.secrets.clear();
        for (const [name, entry] of previous) chat.secrets.set(name, entry);
        throw new Error('This chat has replaced its secrets too many times');
      }
      this.chats.set(key, chat);
      const restore = (): void => {
        chat.secrets.clear();
        for (const [name, entry] of previous) chat.secrets.set(name, entry);
        chat.retired.splice(0, chat.retired.length, ...previousRetired);
        this.chats.set(key, chat);
        this.dropIfEmpty(key, chat);
      };
      try {
        await this.tellGuard();
      } catch (error) {
        restore();
        throw error;
      }
      if (!encrypted && !this.volatile.has(key)) {
        this.volatile.set(key, chat.scope);
        try {
          await this.writeForgotten();
        } catch (error) {
          this.volatile.delete(key);
          restore();
          throw error;
        }
      }
      const undo = (): Promise<void> =>
        this.mutate(() => {
          for (const [, entry] of prepared) this.refused.add(entry);
          const current = this.chats.get(key);
          if (!current) return;
          for (const [name, entry] of prepared) {
            if (current.secrets.get(name) !== entry) continue;
            let earlier = this.replaced.get(entry);
            while (earlier && this.refused.has(earlier))
              earlier = this.replaced.get(earlier);
            if (earlier) {
              current.secrets.set(name, earlier);
              current.retired = current.retired.filter(
                (item) => item.entry !== earlier,
              );
            } else current.secrets.delete(name);
          }
          this.dropIfEmpty(key, current);
          this.notify(current.scope, 'values');
        });
      if (!encrypted && !prepared.some(([name]) => previous.has(name))) {
        try {
          await this.noteDamageRepaired();
        } catch (error) {
          restore();
          throw error;
        }
        this.damaged = false;
        this.notify(chat.scope, 'values');
        return undo;
      }
      try {
        await this.persist(encrypted);
      } catch (error) {
        restore();
        throw error;
      }
      this.damaged = false;
      this.notify(chat.scope, 'values');
      return undo;
    });
  }

  private mutate<T>(change: () => T | Promise<T>): Promise<T> {
    return this.enqueue(async () => {
      await this.load();
      const result = await change();
      await this.persist();
      return result;
    });
  }

  private revoke<T>(deletion: () => T): Promise<T> {
    return this.enqueue(async () => {
      try {
        await this.load();
      } catch (error) {
        this.pendingRevocations.add(deletion);
        throw error;
      }
      const result = deletion();
      await this.persist();
      return result;
    });
  }

  remove(scope: ChatSecretScope, names?: readonly string[]): Promise<string[]> {
    return this.revoke(() => {
      const key = chatKey(scope);
      const chat = this.chats.get(key);
      if (!chat) return [];
      const removed: string[] = [];
      for (const name of names ?? [...chat.secrets.keys()]) {
        const entry = chat.secrets.get(name);
        if (!entry) continue;
        chat.secrets.delete(name);
        this.retire(chat, name, entry);
        removed.push(name);
      }
      this.dropIfEmpty(key, chat);
      if (removed.length) this.notify(chat.scope, 'values');
      return removed.sort();
    });
  }

  endChat(
    scope: ChatSecretScope,
    cutoffMs = Infinity,
    closeId?: string,
  ): Promise<string[]> {
    if (!closeId) return this.revoke(() => this.erase(scope, cutoffMs));
    return this.mutate(async () => {
      const { ids, uncertain } = await this.fences(scope);
      if (uncertain || !ids.includes(closeId))
        throw new Error('Unconfirmed chat close');
      if (this.chats.get(chatKey(scope))?.afterCloses?.includes(closeId))
        return [];
      return this.erase(scope, Infinity);
    });
  }

  private erase(scope: ChatSecretScope, cutoffMs: number): string[] {
    const key = chatKey(scope);
    const chat = this.chats.get(key);
    if (!chat) return [];
    const ended = [
      ...chat.secrets.values(),
      ...chat.retired.map(({ entry }) => entry),
    ].filter((entry) => entry.createdAt <= cutoffMs);
    if (!ended.length) return [];
    for (const entry of ended) this.refused.add(entry);
    const removed: string[] = [];
    for (const [name, entry] of chat.secrets) {
      if (entry.createdAt > cutoffMs) continue;
      chat.secrets.delete(name);
      removed.push(name);
    }
    chat.retired = chat.retired.filter(
      ({ entry }) => entry.createdAt > cutoffMs,
    );
    this.dropIfEmpty(key, chat);
    this.noteForgotten(chat.scope, this.now());
    this.notify(chat.scope, 'values');
    return removed.sort();
  }

  removeScope(scope: {
    projectId: string;
    worktreeId: string;
  }): Promise<Array<{ scope: ChatSecretScope; names: string[] }>> {
    return this.revoke(() => {
      const removed: Array<{ scope: ChatSecretScope; names: string[] }> = [];
      for (const [key, chat] of this.chats) {
        if (
          chat.scope.projectId !== scope.projectId ||
          chat.scope.worktreeId !== scope.worktreeId
        )
          continue;
        removed.push({
          scope: chat.scope,
          names: [...chat.secrets.keys()].sort(),
        });
        this.chats.delete(key);
        this.noteForgotten(chat.scope, this.now());
      }
      for (const { scope: removedScope } of removed)
        this.notify(removedScope, 'values');
      return removed;
    });
  }

  sweepExpired(): Promise<Array<{ scope: ChatSecretScope; names: string[] }>> {
    return this.mutate(async () => {
      const now = this.now();
      const swept: Array<{ scope: ChatSecretScope; names: string[] }> = [];
      const changed: ChatSecretScope[] = [];
      const released = new Map<string, ChatSecretScope>();
      const release = (scope: ChatSecretScope): void => {
        released.set(chatKey(scope), scope);
      };
      for (const [key, chat] of this.chats) {
        const names: string[] = [];
        let unannounced = false;
        for (const [name, entry] of chat.secrets) {
          if (entry.expiresAt > now) continue;
          if (!this.expiryNoticed.has(entry)) unannounced = true;
          chat.secrets.delete(name);
          names.push(name);
        }
        const retired = chat.retired.length;
        chat.retired = chat.retired.filter(
          ({ entry }) => entry.expiresAt > now,
        );
        if (names.length || chat.retired.length < retired) {
          this.noteForgotten(chat.scope, now);
          release(chat.scope);
        }
        this.dropIfEmpty(key, chat);
        if (names.length)
          swept.push({ scope: chat.scope, names: names.sort() });
        if (unannounced) changed.push(chat.scope);
      }
      for (const [path, found] of [...this.secretFiles]) {
        if (this.writingSecretFiles.has(path)) continue;
        const values = found.values.filter(
          ({ entry }) => entry.expiresAt > now,
        );
        if (values.length < found.values.length) {
          this.noteForgotten(found.scope, now, path);
          release(found.scope);
        }
        if (!values.length && !found.lost) {
          this.secretFiles.delete(path);
          release(found.scope);
          continue;
        }
        const record =
          values.length === found.values.length ? found : { ...found, values };
        if (record !== found) this.secretFiles.set(path, record);
        const stagingLeft = await this.removeStaleStagingFiles(path);
        if (stagingLeft || !(await fileIsGone(path))) {
          if (record.goneAt !== undefined)
            this.secretFiles.set(path, {
              scope: record.scope,
              values: record.values,
              ...(record.lost ? { lost: true } : {}),
            });
          continue;
        }
        if (record.lost) {
          this.noteForgotten(record.scope, now, path);
          this.secretFiles.delete(path);
          release(record.scope);
          continue;
        }
        if (record.goneAt === undefined)
          this.secretFiles.set(path, { ...record, goneAt: now });
        else if (record.goneAt + CHAT_SECRET_TTL_MS <= now) {
          this.noteForgotten(record.scope, now, path);
          this.secretFiles.delete(path);
          release(record.scope);
        }
      }
      for (const scope of changed) {
        this.notify(scope, 'values');
        released.delete(chatKey(scope));
      }
      for (const scope of released.values()) this.notify(scope, 'redaction');
      return swept;
    });
  }

  ensureLoaded(): Promise<void> {
    return this.enqueue(() => this.load());
  }

  redactionGroups(
    scope: ChatSecretScope,
    options: { strict?: boolean; root?: string } = {},
  ): Array<Record<string, string>> {
    if (!this.loadSettled) return [];
    const strict = options.strict === true;
    const groups: Array<Record<string, string>> = [];
    const live: Record<string, string> = {};
    for (const [name, entry] of this.live(scope) ?? []) {
      const value = this.plaintext(entry);
      if (value === undefined) {
        if (strict) throw new ChatSecretValuesUnreadableError();
        continue;
      }
      live[name] = value;
    }
    if (Object.keys(live).length) groups.push(live);
    this.addRecordedValues(groups, scope, strict, options.root, strict);
    return groups;
  }

  viewRedactionGroups(
    options: { strict?: boolean } = {},
  ): Array<Record<string, string>> {
    if (!this.loadSettled) return [];
    const groups: Array<Record<string, string>> = [];
    this.addRecordedValues(groups, undefined, options.strict !== false);
    return groups;
  }

  private addRecordedValues(
    groups: Array<Record<string, string>>,
    scope: { projectId: string; worktreeId: string } | undefined,
    strict: boolean,
    root?: string,
    lostFails = false,
  ): void {
    const inScope = (other: {
      projectId: string;
      worktreeId: string;
    }): boolean =>
      scope === undefined ||
      (other.projectId === scope.projectId &&
        other.worktreeId === scope.worktreeId);
    const add = (name: string, entry: StoredEntry, unreadable: Error): void => {
      const value = this.plaintext(entry);
      if (value === undefined) {
        if (strict) throw unreadable;
        return;
      }
      addSecretToGroups(groups, name, value);
    };
    const now = this.now();
    for (const chat of this.chats.values()) {
      if (!inScope(chat.scope)) continue;
      for (const [name, entry] of chat.secrets)
        add(name, entry, new ChatSecretValuesUnreadableError());
      for (const { name, entry } of chat.retired)
        if (entry.expiresAt > now)
          add(name, entry, new ChatSecretValuesUnreadableError());
    }
    for (const [path, record] of this.secretFiles) {
      if (
        !inScope(record.scope) &&
        !(root !== undefined && isInsideFolder(root, path))
      )
        continue;
      if (lostFails && record.lost === true)
        throw new SecretFileValuesLostError();
      for (const { name, entry } of record.values)
        add(name, entry, new SecretFileValuesUnavailableError());
    }
  }

  private plaintext(entry: StoredEntry): string | undefined {
    if (entry.memoryValue !== undefined) return entry.memoryValue;
    if (entry.ciphertext === undefined) return undefined;
    const cached = this.decrypted.get(entry);
    if (cached !== undefined) return cached;
    try {
      const value = this.encryption().decrypt(
        Buffer.from(entry.ciphertext, 'base64'),
      );
      this.decrypted.set(entry, value);
      return value;
    } catch {
      return undefined;
    }
  }

  registerSecretFile(
    scope: ChatSecretScope,
    absolutePath: string,
    values: ReadonlyArray<{ name: string; value: string }>,
    options: { replace?: boolean } = {},
  ): Promise<void> {
    return this.enqueue(async () => {
      await this.load();
      if (options.replace === true && values.length > SECRET_FILE_MAX_VALUES)
        throw new SecretFileFullError();
      const encryption = this.encryption();
      const encrypted = encryption.available();
      const record = this.secretFiles.get(absolutePath);
      const kept = record ? [...record.values] : [];
      for (const { name, value } of values) {
        const index = kept.findIndex(
          (item) => item.name === name && this.plaintext(item.entry) === value,
        );
        const existing = index === -1 ? undefined : kept[index];
        if (existing) {
          if (Number.isFinite(existing.entry.expiresAt))
            kept[index] = {
              name,
              entry: {
                ...existing.entry,
                expiresAt: Number.POSITIVE_INFINITY,
              },
            };
          continue;
        }
        const entry: StoredEntry = encrypted
          ? {
              ciphertext: encryption.encrypt(value).toString('base64'),
              createdAt: this.now(),
              expiresAt: Number.POSITIVE_INFINITY,
            }
          : {
              memoryValue: value,
              createdAt: this.now(),
              expiresAt: Number.POSITIVE_INFINITY,
            };
        kept.push({ name, entry });
      }
      if (
        options.replace !== true &&
        kept.filter(({ entry }) => !Number.isFinite(entry.expiresAt)).length >
          SECRET_FILE_MAX_VALUES
      )
        throw new SecretFileFullError();
      if (record?.lost && chatKey(record.scope) !== chatKey(scope))
        this.noteForgotten(record.scope, this.now());
      const next: SecretFileRecord = {
        scope: {
          projectId: scope.projectId,
          worktreeId: scope.worktreeId,
          chatId: scope.chatId,
        },
        values: kept,
        ...(record?.lost ? { lost: true } : {}),
      };
      this.secretFiles.set(absolutePath, next);
      try {
        await this.tellGuard();
        await this.persist();
      } catch (error) {
        logMainProcessWarn("[agent-secrets] Couldn't record a secrets file");
        throw error;
      } finally {
        this.notify(scope, 'redaction');
      }
    });
  }

  beginSecretFileWrite(absolutePath: string): void {
    this.writingSecretFiles.set(
      absolutePath,
      (this.writingSecretFiles.get(absolutePath) ?? 0) + 1,
    );
  }

  finishSecretFileWrite(absolutePath: string): void {
    const count = (this.writingSecretFiles.get(absolutePath) ?? 1) - 1;
    if (count > 0) this.writingSecretFiles.set(absolutePath, count);
    else this.writingSecretFiles.delete(absolutePath);
  }

  keepOnlySecretFileValues(
    absolutePath: string,
    values: ReadonlyArray<{ name: string; value: string }>,
  ): Promise<void> {
    return this.enqueue(async () => {
      await this.load();
      const record = this.secretFiles.get(absolutePath);
      if (!record) return;
      const retireAt = this.now() + CHAT_SECRET_TTL_MS;
      const next = record.values.map((item) =>
        values.some(
          ({ name, value }) =>
            item.name === name && this.plaintext(item.entry) === value,
        ) || Number.isFinite(item.entry.expiresAt)
          ? item
          : { name: item.name, entry: { ...item.entry, expiresAt: retireAt } },
      );
      const installed: SecretFileRecord = { ...record, values: next };
      if (record.lost) this.noteForgotten(record.scope, this.now());
      delete installed.lost;
      this.secretFiles.set(absolutePath, installed);
      await this.persist();
    });
  }

  private async removeStaleStagingFiles(target: string): Promise<boolean> {
    const folder = dirname(target);
    let names: string[];
    try {
      names = await readdir(folder);
    } catch {
      return !(await fileIsGone(folder));
    }
    const cutoff = this.now() - STALE_STAGING_MS;
    let left = false;
    for (const name of names) {
      if (secretFileStagedAs(name) !== basename(target)) continue;
      const path = join(folder, name);
      try {
        if ((await lstat(path)).mtimeMs < cutoff)
          await rm(path, { force: true });
        else left = true;
      } catch {
        if (!(await fileIsGone(path))) left = true;
      }
    }
    return left;
  }

  private recordedPathFor(absolutePath: string): string | undefined {
    return namesOfSecretFile(absolutePath).find((path) =>
      this.secretFiles.has(path),
    );
  }

  isSecretFile(absolutePath: string): boolean {
    const recorded = this.recordedPathFor(absolutePath);
    return (
      recorded !== undefined &&
      this.secretFiles.get(recorded)?.goneAt === undefined
    );
  }

  wasEverSecretFile(absolutePath: string): boolean {
    if (this.forgottenUnreadable || this.recordedPathFor(absolutePath))
      return true;
    const names = namesOfSecretFile(absolutePath);
    return [...this.forgotten.values()].some(({ files }) =>
      files?.some((file) => names.includes(file)),
    );
  }

  readForExecution(
    record: string,
    refs: readonly string[],
  ): Promise<Map<string, string>> {
    return this.enqueue(async () => {
      await this.load();
      const values = new Map<string, string>();
      for (const chat of this.chats.values()) {
        if (chatSecretRecord(chat.scope) !== record) continue;
        const secrets = await this.readable(chat.scope);
        if (!secrets) break;
        const used: StoredEntry[] = [];
        for (const [name, entry] of secrets) {
          const ref = storedSecretRef(CHAT_SECRET_FAMILY, record, name);
          if (!refs.includes(ref)) continue;
          const value =
            entry.memoryValue ??
            (entry.ciphertext !== undefined
              ? this.encryption().decrypt(
                  Buffer.from(entry.ciphertext, 'base64'),
                )
              : undefined);
          if (value !== undefined) {
            values.set(ref, value);
            used.push(entry);
          }
        }
        this.recordUse(chat, used);
        break;
      }
      return values;
    });
  }

  async audit(entry: AgentSecretAuditEntry): Promise<void> {
    const path = (this.options.auditFilePath ?? getAgentSecretAuditFilePath)();
    const line = {
      at: new Date(this.now()).toISOString(),
      event: entry.event,
      projectId: entry.scope.projectId,
      worktreeId: entry.scope.worktreeId,
      chatId: entry.scope.chatId,
      names: [...entry.names].sort(),
      ...(entry.sources ? { sources: entry.sources } : {}),
      ...(entry.reason ? { reason: entry.reason } : {}),
      ...(entry.tool ? { tool: entry.tool } : {}),
      ...(entry.commandDigest ? { commandDigest: entry.commandDigest } : {}),
      ...(entry.path ? { path: entry.path } : {}),
      ...(entry.answeredFrom ? { answeredFrom: entry.answeredFrom } : {}),
    };
    try {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      await appendFile(path, `${JSON.stringify(line)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
      });
    } catch {
      logMainProcessWarn('[agent-secrets] Could not record an audit event');
    }
  }
}

export function chatSecretBindings(
  scope: ChatSecretScope,
  env: Readonly<Record<string, string>>,
): ExecutionSecretBinding[] {
  const record = chatSecretRecord(scope);
  return Object.entries(env).map(([variable, name]) => ({
    name: variable,
    source: {
      kind: 'stored-secret',
      family: CHAT_SECRET_FAMILY,
      record,
      ref: storedSecretRef(CHAT_SECRET_FAMILY, record, name),
    },
  }));
}

let store: ChatSecretStore | null = null;

export function getChatSecretStore(): ChatSecretStore {
  return (store ??= new ChatSecretStore());
}

export function setChatSecretStoreForTests(next: ChatSecretStore | null): void {
  if (process.env.NODE_ENV !== 'test')
    throw new Error('Only tests may replace the chat secret store.');
  store = next;
}
