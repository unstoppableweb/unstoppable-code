import {
  evaluateStorageWrite,
  STORAGE_OWNERSHIP,
  StorageWriteRefusedError,
  type StorageHostPlatform,
  type StorageOwnershipRow,
  type StorageWriteDecision,
} from '../../storage';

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
  'chat_history_legacy',
  'chat_bundle_staging',
  'usage_limited_chats',
  'usage_limit_resume_authorizations',
  'resume_queue',
] as const);

export function isAgentDaemonHostingRequired(
  rows: readonly StorageOwnershipRow[] = STORAGE_OWNERSHIP,
): boolean {
  return AGENT_HOST_NAMESPACES.every(
    (namespace) => evaluateStorageWrite(namespace, 'daemon', rows).allowed,
  );
}

export type ChatStorageWriterPrincipal = 'electron_main' | 'daemon';

export const CHAT_STORAGE_WRITER_NAMESPACES = Object.freeze([
  'chat_storage_v2',
  'chat_storage_manifests',
] as const);

export function assertChatStorageWriteAllowed(
  principal: ChatStorageWriterPrincipal,
  rows: readonly StorageOwnershipRow[] = STORAGE_OWNERSHIP,
): void {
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

export function evaluateClaudeWorkerRuntimeWrite(
  rows: readonly StorageOwnershipRow[] = STORAGE_OWNERSHIP,
  platform?: StorageHostPlatform,
): StorageWriteDecision {
  return evaluateStorageWrite(
    'claude_worker_runtime',
    'daemon',
    rows,
    platform,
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
