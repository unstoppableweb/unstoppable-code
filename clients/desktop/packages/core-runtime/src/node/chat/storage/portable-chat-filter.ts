import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import type { PersistedChatMessage } from '@canopy/agent-transcript/types';
import { readAntigravityVerification } from '@canopy/protocol/session-recovery';
import { scanDeltaJournalFrames } from './chat-delta-journal/format';
import type {
  ChatArchiveIndex,
  ChatLiveIndex,
  ChatRecoveryIndex,
  ChatStorageV2,
} from './chat-storage-v2';
import type { PortableChatProjection } from './portable-chat-capture';

/*
 * CAN-6995 (boss ruling 2a-1): the privacy filter a project bundle's chat
 * storage passes through on export and on import, in core-runtime so
 * core-daemon applies it. It fails closed: it strips the UNION of what two
 * filters strip.
 *
 *  - develop's (desktop `portable-chat-message.ts` and
 *    `feedback-chat-evidence.ts`): an Antigravity account verification link
 *    on a text block (kept only as an empty manual notice) and any evidence
 *    file holding one;
 *  - #14172's (head bdf3bf8a462, read only): host-bound agent inputs. A
 *    non-empty `agentWindowBinding` member withholds an evidence file, and a
 *    tab's `agentContextWindowChatId`, its bound input delivery rows and its
 *    bound queued requests never leave the host.
 *
 * Members are matched by name, so this needs none of #14172's types; when
 * #14172 lands its own filters stay a subset of this one (the parity case in
 * the work-entry registry golden checks both).
 */

const BLOCK_FIELD = 'antigravityVerification';
const EVENT_FIELD = 'canopy_antigravity_verification';
const WINDOW_BINDING = 'agentWindowBinding';
const HOST_MEMBER =
  /"(?:antigravityVerification|canopy_antigravity_verification|agentWindowBinding)"\s*:/;

function mayContainHostData(bytes: Buffer): boolean {
  return (
    bytes.includes(`"${WINDOW_BINDING}"`) ||
    bytes.includes(`"${BLOCK_FIELD}"`) ||
    bytes.includes(`"${EVENT_FIELD}"`) ||
    bytes.includes('\\u00') // An escaped ASCII character in a JSON key.
  );
}

/**
 * Torn or corrupt input can't be parsed: withhold it when a host-only member
 * name is there, not for prose or a JSON escape alone.
 */
function hasPartialHostMember(bytes: Buffer): boolean {
  if (!mayContainHostData(bytes)) return false;
  const text = bytes
    .toString('latin1')
    .replace(/\\u00([a-fA-F0-9]{2})/g, (_, hex: string) =>
      String.fromCharCode(Number.parseInt(hex, 16)),
    );
  return HOST_MEMBER.test(text);
}

/** Inspects members, not text that quotes a member name or mentions a URL. */
function checkRecord(bytes: Buffer): 'clean' | 'sensitive' | 'unreadable' {
  if (!mayContainHostData(bytes)) return 'clean';
  let sensitive = false;
  try {
    JSON.parse(bytes.toString('utf8'), (key: string, value: unknown) => {
      if (key === WINDOW_BINDING && typeof value === 'string' && value !== '')
        sensitive = true;
      if (
        (key === BLOCK_FIELD || key === EVENT_FIELD) &&
        readAntigravityVerification(value)?.url !== undefined
      )
        sensitive = true;
      return value;
    });
    return sensitive ? 'sensitive' : 'clean';
  } catch {
    return 'unreadable';
  }
}

/** Whether evidence bytes hold host-only data (see the module comment). */
export async function portableEvidenceHasHostData(
  bytes: Buffer,
  path: string,
): Promise<boolean> {
  if (!hasPartialHostMember(bytes)) return false;
  if (bytes.subarray(0, 4).equals(Buffer.from('CDJ1'))) {
    try {
      const { frames, validEnd } = await scanDeltaJournalFrames(bytes);
      return (
        frames.some(({ payload }) => checkRecord(payload) !== 'clean') ||
        hasPartialHostMember(bytes.subarray(validEnd))
      );
    } catch {
      // Recovery evidence may have damaged headers between intact frames.
      return true;
    }
  }
  // Legacy aggregate JSON, sidecars and recovery copies may be pretty-printed.
  // Raw audit events, canonical rows and pending transactions are JSONL.
  if (!path.endsWith('.jsonl')) {
    const result = checkRecord(bytes);
    if (result !== 'unreadable') return result === 'sensitive';
    if (path.endsWith('.json')) return true;
  }
  for (let start = 0; start < bytes.length; ) {
    const newline = bytes.indexOf(10, start);
    const end = newline === -1 ? bytes.length : newline;
    const row = bytes.subarray(start, end);
    const result = checkRecord(row);
    if (
      result === 'sensitive' ||
      (result === 'unreadable' && hasPartialHostMember(row))
    )
      return true;
    start = end + 1;
  }
  return false;
}

/** Evidence files over this size are scanned as a stream. */
const WHOLE_FILE_LIMIT = 64 * 1024 * 1024;

/**
 * Whether an evidence file holds host-only data. Oversized opaque evidence
 * (raw migration backups) is withheld when it has a binding member, or both
 * a verification member and a challenge URL member, which need not be
 * adjacent: a torn journal may separate them.
 */
export async function portableEvidenceFileHasHostData(
  path: string,
): Promise<boolean> {
  if ((await stat(path)).size <= WHOLE_FILE_LIMIT)
    return portableEvidenceHasHostData(await readFile(path), path);
  let encodedTail = '';
  let normalizedTail = '';
  let member = false;
  let challenge = false;
  for await (const chunk of createReadStream(path, { encoding: 'latin1' })) {
    const raw = encodedTail + String(chunk);
    // A JSON escape can straddle read boundaries.
    encodedTail = /\\(?:u[\da-fA-F]{0,3})?$/.exec(raw)?.[0] ?? '';
    const decoded = raw
      .slice(0, raw.length - encodedTail.length)
      .replace(/\\u00([\da-fA-F]{2})/g, (_, hex: string) =>
        String.fromCharCode(Number.parseInt(hex, 16)),
      )
      .replace(/\\\//g, '/');
    const text = (normalizedTail + decoded).replace(/\s+/g, ' ');
    if (/"agentWindowBinding" *:/.test(text)) return true;
    member ||=
      /"(?:antigravityVerification|canopy_antigravity_verification)" *:/.test(
        text,
      );
    challenge ||=
      /"url" *: *"https:\/\/accounts\.google\.com\/v3\/signin\/continue(?:\?|")/.test(
        text,
      );
    if (member && challenge) return true;
    normalizedTail = text.slice(-128);
  }
  return false;
}

/** Keeps an evidence file only when it holds no host-only data. */
export async function keepPortableEvidence(path: string): Promise<boolean> {
  return !(await portableEvidenceFileHasHostData(path));
}

/**
 * A message as a portable chat shows it: an account verification link
 * becomes an empty manual notice (only the source has the link).
 */
export function portableChatMessage(
  message: PersistedChatMessage,
): PersistedChatMessage {
  if (
    !Array.isArray(message.blocks) ||
    !message.blocks.some(
      (block) =>
        block?.type === 'text' && block.antigravityVerification !== undefined,
    )
  )
    return message;
  return {
    ...message,
    blocks: message.blocks.map((block) => {
      if (block?.type !== 'text' || block.antigravityVerification === undefined)
        return block;
      const { antigravityVerification, ...portable } = block;
      return readAntigravityVerification(antigravityVerification)
        ? { ...portable, antigravityVerification: {} }
        : portable;
    }),
  };
}

/** The projection `ChatStorageV2.copyTo` applies to every portable copy. */
export const PORTABLE_CHAT_PROJECTION: PortableChatProjection = {
  projectMessage: portableChatMessage,
  keepEvidence: keepPortableEvidence,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function boundRow(row: unknown): boolean {
  if (!isRecord(row)) return false;
  const binding = row[WINDOW_BINDING];
  const request = row.request;
  return (
    binding !== undefined ||
    (isRecord(request) && request[WINDOW_BINDING] !== undefined)
  );
}

/** Strips one tab's host-bound inputs (#14172 `omitBoundAgentInputs`). */
function stripBoundTab(tab: object): void {
  Reflect.deleteProperty(tab, 'agentContextWindowChatId');
  const ledger: unknown = Reflect.get(tab, 'inputDelivery');
  if (isRecord(ledger) && Array.isArray(ledger.rows))
    ledger.rows = ledger.rows.filter((row: unknown) => !boundRow(row));
}

export interface PortableChatIndexes {
  live: ChatLiveIndex;
  archive: ChatArchiveIndex;
  recovery: ChatRecoveryIndex;
}

/**
 * The index projection of a portable copy: host-bound agent inputs never
 * leave the host, and an import also drops the archived tabs' approval
 * choices (a bundle never grants approvals on the host it lands on).
 */
export function projectPortableChatIndexes(
  indexes: PortableChatIndexes,
  stripHistoryApprovals: boolean,
): void {
  const { live, archive } = indexes;
  live.tabs.forEach(stripBoundTab);
  for (const entry of archive.archived) {
    stripBoundTab(entry.tab);
    if (stripHistoryApprovals) {
      Reflect.deleteProperty(entry.tab, 'approvalMode');
      Reflect.deleteProperty(entry.tab, 'sessionApprovalRules');
    }
  }
  for (const runtime of Object.values(live.runtimeByChatId)) {
    const queued: unknown = Reflect.get(runtime, 'queuedMessages');
    if (Array.isArray(queued))
      Reflect.set(
        runtime,
        'queuedMessages',
        queued.filter((row: unknown) => !boundRow(row)),
      );
  }
}

/**
 * A portable copy of one chat scope: canonical rows projected through
 * {@link portableChatMessage}, evidence kept only when it holds no host-only
 * data, and indexes projected through {@link projectPortableChatIndexes}.
 */
export function copyPortableChatScope(
  source: ChatStorageV2,
  destination: ChatStorageV2,
  stripHistoryApprovals = false,
): Promise<void> {
  return source.copyTo(
    destination,
    (indexes) => {
      projectPortableChatIndexes(indexes, stripHistoryApprovals);
    },
    PORTABLE_CHAT_PROJECTION,
  );
}
