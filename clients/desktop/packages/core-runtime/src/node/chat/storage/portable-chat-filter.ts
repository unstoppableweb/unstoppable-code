import { dirname } from 'node:path';
import type { PersistedChatMessage } from '@canopy/agent-transcript/types';
import { readAntigravityVerification } from '@canopy/protocol/session-recovery';
import { dropPendingBind } from '../state/lib/remote-turn-pending-bind';
import { scanDeltaJournalFrames } from './chat-delta-journal/format';
import { confinedFsFor, type ConfinedFs } from './confined-fs';
import type {
  ChatArchiveIndex,
  ChatIndexEntry,
  ChatLiveIndex,
  ChatRecoveryIndex,
  ChatStorageV2,
} from './chat-storage-v2';
import type { PortableChatProjection } from './portable-chat-capture';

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
    bytes.includes('\\u00')
  );
}

function hasPartialHostMember(bytes: Buffer): boolean {
  if (!mayContainHostData(bytes)) return false;
  const text = bytes
    .toString('latin1')
    .replace(/\\u00([a-fA-F0-9]{2})/g, (_, hex: string) =>
      String.fromCharCode(Number.parseInt(hex, 16)),
    );
  return HOST_MEMBER.test(text);
}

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
      return true;
    }
  }
  if (!path.endsWith('.jsonl')) {
    const result = checkRecord(bytes);
    if (result !== 'unreadable') return result === 'sensitive';
    if (path.endsWith('.json')) return true;
  }
  for (let start = 0; start < bytes.length;) {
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

const WHOLE_FILE_LIMIT = 64 * 1024 * 1024;

export async function portableEvidenceFileHasHostData(
  path: string,
  files: ConfinedFs = confinedFsFor(dirname(path)),
): Promise<boolean> {
  if ((await files.stat(path)).size <= WHOLE_FILE_LIMIT)
    return portableEvidenceHasHostData(await files.readFile(path), path);
  let encodedTail = '';
  let normalizedTail = '';
  let member = false;
  let challenge = false;
  for await (const chunk of files.createReadStream(path, {
    encoding: 'latin1',
  })) {
    const raw = encodedTail + String(chunk);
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

export async function keepPortableEvidence(
  path: string,
  files: ConfinedFs = confinedFsFor(dirname(path)),
): Promise<boolean> {
  return !(await portableEvidenceFileHasHostData(path, files));
}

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

export const PORTABLE_CHAT_PROJECTION: PortableChatProjection = {
  projectMessage: portableChatMessage,
  keepEvidence: (path) => keepPortableEvidence(path),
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

function stripBoundTab(tab: ChatIndexEntry): void {
  dropPendingBind(tab);
  Reflect.deleteProperty(tab, 'agentContextWindowChatId');
  Reflect.deleteProperty(tab, 'sharedRun');
  const ledger: unknown = Reflect.get(tab, 'inputDelivery');
  if (isRecord(ledger) && Array.isArray(ledger.rows))
    ledger.rows = ledger.rows.filter((row: unknown) => !boundRow(row));
}

export interface PortableChatIndexes {
  live: ChatLiveIndex;
  archive: ChatArchiveIndex;
  recovery: ChatRecoveryIndex;
}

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
