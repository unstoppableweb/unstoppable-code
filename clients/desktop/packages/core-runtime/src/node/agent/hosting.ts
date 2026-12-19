import {
  evaluateStorageWrite,
  STORAGE_OWNERSHIP,
  StorageWriteRefusedError,
  type StorageHostPlatform,
  type StorageOwnershipRow,
  type StorageWriteDecision,
} from '../../storage';

/**
 * The namespaces the daemon agent host writes, which the chat-rows switch-on
 * (CAN-7085) hands to the daemon in one commit. The legacy chat inputs stay
 * with the in-app host, and the usage-limit and resume-queue rows flip in a
 * later commit (CAN-4707, CAN-4708), so neither set is listed here.
 */
export const AGENT_HOST_NAMESPACES = Object.freeze([
  'chat_storage_v2',
  'chat_storage_manifests',
  'chat_search_index',
  'chat_plugins',
  'chat_import_staging',
  'workspace_derived',
  'delegation_records',
  'delegation_startup_stream_repair_checkpoint',
  'claude_process_pids',
  'codex_app_server_pids',
  'codex_reconstruction_seeds',
  'claude_worker_runtime',
  'delegation_transcript_spools',
] as const);

/**
 * Compiled ownership, never a runtime opt-in: true only when every agent host
 * namespace admits the daemon. Mixed ownership is not activation, and a row
 * missing from the table refuses, so today's compiled rows answer false.
 */
export function isAgentDaemonHostingRequired(
  rows: readonly StorageOwnershipRow[] = STORAGE_OWNERSHIP,
): boolean {
  return AGENT_HOST_NAMESPACES.every(
    (namespace) => evaluateStorageWrite(namespace, 'daemon', rows).allowed,
  );
}

/*
 * Which process may write chat storage (CAN-6995, chat host design §2.2
 * item 2): the row policy alone, with no storage access, so a host's
 * presence marker and the chat storage writers apply one gate. It lives
 * beside the agent host predicate, which reads the same rows.
 */

/** The principals that open chat storage writers. */
export type ChatStorageWriterPrincipal = 'electron_main' | 'daemon';

/** The rows a chat writer writes: the scope tree and its manifest. */
export const CHAT_STORAGE_WRITER_NAMESPACES = Object.freeze([
  'chat_storage_v2',
  'chat_storage_manifests',
] as const);

/**
 * Throws `StorageWriteRefusedError` unless `principal` may write chat
 * storage under `rows`.
 *
 * Every refusal is final except one: while a chat namespace has no row at
 * all, Electron main keeps writing. That is today's state (no chat row has
 * been added yet, CAN-7085), and Electron main is today's only chat writer;
 * refusing it would stop every desktop chat. The daemon gets no such
 * allowance: it writes chat storage only under a row that names it. Once a
 * row exists, its decision applies to both, so a `daemon` row refuses
 * Electron main with `daemon_owned`.
 */
export function assertChatStorageWriteAllowed(
  principal: ChatStorageWriterPrincipal,
  rows: readonly StorageOwnershipRow[] = STORAGE_OWNERSHIP,
): void {
  // Each namespace by literal, as every guarded agent host write names it
  // (agent-host-namespaces golden); CHAT_STORAGE_WRITER_NAMESPACES lists the
  // same two.
  admitChatNamespace(
    'chat_storage_v2',
    principal,
    evaluateStorageWrite('chat_storage_v2', principal, rows),
  );
  admitChatNamespace(
    'chat_storage_manifests',
    principal,
    evaluateStorageWrite('chat_storage_manifests', principal, rows),
  );
}

/**
 * CAN-9909 U1-min: Electron main's decision on a Claude worker's runtime
 * directory under `rows`, on `platform` (the host's own, for a row scoped by
 * `legacyPlatforms`).
 *
 * Electron main is the row's only writer: the daemon runs no Claude terminal
 * workers. So Electron main writes while the row is legacy and names it (or,
 * like the chat rows, while the row is absent from the compiled table), and a
 * row that hands the namespace to the daemon refuses it with `daemon_owned`.
 * Worker mode and the write guard read this one decision, so worker mode is
 * never on while the guard refuses.
 */
export function evaluateClaudeWorkerRuntimeWrite(
  rows: readonly StorageOwnershipRow[] = STORAGE_OWNERSHIP,
  platform?: StorageHostPlatform,
): StorageWriteDecision {
  const decision = evaluateStorageWrite(
    'claude_worker_runtime',
    'electron_main',
    rows,
    platform,
  );
  return decision.allowed || decision.reason !== 'unknown_namespace'
    ? decision
    : { allowed: true };
}

/**
 * Throws `StorageWriteRefusedError` unless Electron main may create a Claude
 * worker's runtime directory (see `evaluateClaudeWorkerRuntimeWrite`).
 */
export function assertClaudeWorkerRuntimeWriteAllowed(
  rows: readonly StorageOwnershipRow[] = STORAGE_OWNERSHIP,
  platform?: StorageHostPlatform,
): void {
  const decision = evaluateClaudeWorkerRuntimeWrite(rows, platform);
  if (!decision.allowed)
    throw new StorageWriteRefusedError(
      'claude_worker_runtime',
      'electron_main',
      decision.reason,
    );
}

function admitChatNamespace(
  namespace: (typeof CHAT_STORAGE_WRITER_NAMESPACES)[number],
  principal: ChatStorageWriterPrincipal,
  decision: StorageWriteDecision,
): void {
  if (decision.allowed) return;
  if (decision.reason === 'unknown_namespace' && principal === 'electron_main')
    return;
  throw new StorageWriteRefusedError(namespace, principal, decision.reason);
}
