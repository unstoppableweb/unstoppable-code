import { isUtf8 } from 'node:buffer';
import fs from 'node:fs';
import path from 'node:path';
import type { CloudCopyAudience } from './types';
import { isStorageOutcomeUnknownError } from '../../../storage';
import { damagedCopyPath } from '../../damaged-copies';
import { isErrnoException } from '../../type-guards';
import { logMainProcessWarn, writeFileAtomicallySync } from './host';

export interface CloudCopyConsent {
  accountId: string;
  remoteId: string;
  keepInStep: boolean;
  consentedAt: string;
  selectedOptionalResourceIds: string[];
  files: string[];
  withheld: string[];
  audience?: CloudCopyAudience;
  sourceFingerprint?: string;
}

const AUDIENCES: readonly CloudCopyAudience[] = [
  'private',
  'public_link',
  'team',
  'organization',
];

const isAudience = (value: unknown): value is CloudCopyAudience =>
  AUDIENCES.some((audience) => audience === value);

const CONSENTS_FILE = '.cloud-copy-consents.json';

const FILE_VERSION = 1;

interface StoredEntries {
  entries: Record<string, unknown>;
  damagedBytes?: Buffer;
}

function readEntries(filePath: string): StoredEntries | 'newer' | 'unreadable' {
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(filePath);
  } catch (error) {
    return isErrnoException(error) && error.code === 'ENOENT'
      ? { entries: {} }
      : 'unreadable';
  }
  const damaged = { entries: {}, damagedBytes: bytes };
  if (!isUtf8(bytes)) return damaged;
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch {
    return damaged;
  }
  if (!isPlainRecord(parsed)) return damaged;
  if (!('version' in parsed)) return { entries: { ...parsed } };
  if (parsed.version !== FILE_VERSION) return 'newer';
  return isPlainRecord(parsed.entries)
    ? { entries: { ...parsed.entries } }
    : damaged;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const NEWER_FILE_MESSAGE =
  'A newer version of the app wrote this file, so it is left as it is.';
const UNREADABLE_FILE_MESSAGE =
  "The consents file can't be read, so it is left as it is.";

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === 'string');

function parseConsent(value: unknown): CloudCopyConsent | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return null;
  const record: Record<string, unknown> = { ...value };
  const {
    accountId,
    remoteId,
    keepInStep,
    consentedAt,
    selectedOptionalResourceIds,
    files,
    withheld,
    audience,
    sourceFingerprint,
  } = record;
  if (
    typeof accountId !== 'string' ||
    typeof remoteId !== 'string' ||
    typeof keepInStep !== 'boolean' ||
    typeof consentedAt !== 'string' ||
    !isStringArray(selectedOptionalResourceIds) ||
    !isStringArray(files) ||
    !isStringArray(withheld)
  )
    return null;
  return {
    accountId,
    remoteId,
    keepInStep,
    consentedAt,
    selectedOptionalResourceIds,
    files,
    withheld,
    ...(isAudience(audience) ? { audience } : {}),
    ...(typeof sourceFingerprint === 'string' ? { sourceFingerprint } : {}),
  };
}

export class CloudCopyConsentStore {
  constructor(private readonly filePath: string) {}

  static inSkillsRoot(skillsRoot: string): CloudCopyConsentStore {
    return new CloudCopyConsentStore(path.join(skillsRoot, CONSENTS_FILE));
  }

  read(): Record<string, CloudCopyConsent> {
    const stored = readEntries(this.filePath);
    if (stored === 'newer' || stored === 'unreadable') return {};
    const consents: Record<string, CloudCopyConsent> = {};
    for (const [localId, value] of Object.entries(stored.entries)) {
      const consent = parseConsent(value);
      if (consent !== null) consents[localId] = consent;
    }
    return consents;
  }

  get(localId: string): CloudCopyConsent | null {
    return this.read()[localId] ?? null;
  }

  set(
    localId: string,
    consent: CloudCopyConsent,
    beforeCommit?: () => void,
  ): void {
    const stored = this.storedForWrite();
    this.write(
      { ...stored.entries, [localId]: consent },
      stored.damagedBytes,
      beforeCommit,
    );
  }

  clearByRemoteId(remoteId: string, beforeCommit?: () => void): void {
    const stored = readEntries(this.filePath);
    if (stored === 'newer') return;
    if (stored === 'unreadable') throw new Error(UNREADABLE_FILE_MESSAGE);
    const { entries } = stored;
    const kept = Object.fromEntries(
      Object.entries(entries).filter(
        ([, value]) => !isPlainRecord(value) || value.remoteId !== remoteId,
      ),
    );
    if (Object.keys(kept).length !== Object.keys(entries).length)
      this.write(kept, stored.damagedBytes, beforeCommit);
  }

  private storedForWrite(): StoredEntries {
    const stored = readEntries(this.filePath);
    if (stored === 'newer') throw new Error(NEWER_FILE_MESSAGE);
    if (stored === 'unreadable') throw new Error(UNREADABLE_FILE_MESSAGE);
    return stored;
  }

  private write(
    entries: Record<string, unknown>,
    damagedBytes: Buffer | undefined,
    beforeCommit?: () => void,
  ): void {
    beforeCommit?.();
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    if (damagedBytes)
      writeFileAtomicallySync(damagedCopyPath(this.filePath), damagedBytes, {
        durable: true,
      });
    try {
      writeFileAtomicallySync(
        this.filePath,
        `${JSON.stringify({ version: FILE_VERSION, entries }, null, 2)}\n`,
        { encoding: 'utf8', durable: true },
      );
    } catch (error) {
      if (!isStorageOutcomeUnknownError(error)) throw error;
      logMainProcessWarn(
        '[skills] Cloud copy consents installed, but their folder flush failed',
        error,
      );
    }
  }
}
