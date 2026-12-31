import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { createReadStream, type Dirent } from 'node:fs';
import { createInterface } from 'node:readline';
import { connectExecutionHostChannel } from '@canopy/core-platform/execution-host/channel';
import type { InterruptedWorkScanStartMessage } from './interrupted-work-scan-message';
import {
  installWorktreeRowSource,
  worktreeIdForStorageKey,
} from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import {
  chatStorageScopeIds,
  readChatStorageDiscoveryIndex,
} from './chat-storage-discovery';
import {
  isSealedChatScope,
  isSealedChatScopeId,
} from './chat-scope-file-codec';

export interface InterruptedWorkScan {
  chatScopes: Array<{ projectId: string; worktreeId: string }>;
  pipelineIds: string[];
  /** Daemon runs with a commit step whose hooks startup catches up on (CAN-6012 D3). */
  daemonCommitHookIds: string[];
  errors: string[];
}
const interruptedStatuses = new Set([
  'queued',
  'starting',
  'streaming',
  'awaiting_input',
  'completing',
]);
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function isInterruptedWorkScanStartMessage(
  value: unknown,
): value is InterruptedWorkScanStartMessage {
  return (
    record(value) &&
    Array.isArray(value.roots) &&
    Array.from(value.roots).every((root) => typeof root === 'string') &&
    typeof value.executionsDir === 'string' &&
    typeof value.workflowAssistantChatsDir === 'string'
  );
}
async function directories(path: string, errors: string[]): Promise<Dirent[]> {
  try {
    return await readdir(path, { withFileTypes: true });
  } catch (error) {
    if (record(error) && error.code === 'ENOENT') return [];
    errors.push(`Recovery directory ${path}: ${String(error)}`);
    return [];
  }
}
async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}
/**
 * Parse histories only in a worker. Return identities, never transcript
 * contents. A sealed workflow assistant scope, in the
 * `workflowAssistantChatsDir` main passes, is skipped unread: this worker has
 * no sealed storage to open it with. If main omits that root, sealed-looking
 * scope ids are still skipped fail-closed.
 */
export async function scanInterruptedWork(
  roots: string[],
  executionsDir: string,
  workflowAssistantChatsDir?: string,
): Promise<InterruptedWorkScan> {
  const result: InterruptedWorkScan = {
    chatScopes: [],
    pipelineIds: [],
    daemonCommitHookIds: [],
    errors: [],
  };
  for (const root of roots) {
    for (const workspace of await directories(root, result.errors)) {
      if (!workspace.isDirectory()) continue;
      const dir = join(root, workspace.name);
      const names = new Set<string>();
      let canonicalScopes = new Set<string>();
      try {
        canonicalScopes = new Set(await chatStorageScopeIds(dir));
      } catch (error) {
        result.errors.push(
          `Chat storage discovery ${workspace.name}: ${String(error)}`,
        );
      }
      const sealed = (worktreeId: string): boolean =>
        workflowAssistantChatsDir === undefined
          ? isSealedChatScopeId(worktreeId)
          : isSealedChatScope(dir, worktreeId, workflowAssistantChatsDir);
      for (const worktreeId of Array.from(canonicalScopes)) {
        if (sealed(worktreeId)) continue;
        let candidate = false;
        try {
          const index = await readChatStorageDiscoveryIndex(dir, worktreeId);
          candidate =
            Object.values(index.runtimeByChatId).some(
              (runtime) =>
                record(runtime) &&
                (interruptedStatuses.has(String(runtime.status)) ||
                  (Array.isArray(runtime.queuedMessageIds) &&
                    runtime.queuedMessageIds.length > 0) ||
                  // An accepted send left `admitting` (or `dispatching`) has
                  // no queued id and may leave the runtime idle (CAN-4112).
                  (Array.isArray(runtime.queuedMessages) &&
                    runtime.queuedMessages.length > 0)),
            ) ||
            index.tabs.some(
              (tab) =>
                (record(tab.claudeTerminal) &&
                  ['running', 'starting'].includes(
                    String(tab.claudeTerminal.turnState),
                  )) ||
                (record(tab.transcript) &&
                  (tab.transcript.hasOrdinaryActiveRows ??
                    tab.transcript.hasActiveSidecar) === true),
            );
          // Journal records after a delta-journal checkpoint are replayed
          // into the index above, but descriptors of the chats they touched
          // are only projected on load; let the repository replay them.
          if (index.pendingJournal) candidate = true;
          // A pending transaction may contain newer runtime metadata than
          // the published index. Let the repository replay it before admission.
          if (!candidate) {
            try {
              candidate =
                (
                  await stat(
                    join(
                      dir,
                      'chat-storage-v2',
                      worktreeId,
                      'metadata-journal.jsonl',
                    ),
                  )
                ).size > 0;
            } catch (error) {
              if (!(record(error) && error.code === 'ENOENT')) throw error;
            }
          }
        } catch (error) {
          candidate = true;
          result.errors.push(
            `Chat storage ${workspace.name}/${worktreeId}: ${String(error)}`,
          );
        }
        if (candidate)
          result.chatScopes.push({
            projectId: workspace.name,
            // The scanned name is the storage key; emit the worktree ID.
            worktreeId: worktreeIdForStorageKey(workspace.name, worktreeId),
          });
      }
      for (const [folder, suffix] of [
        ['chats', '.json'],
        ['chat-journals', '.jsonl'],
      ]) {
        for (const entry of await directories(
          join(dir, folder),
          result.errors,
        )) {
          if (entry.isFile() && entry.name.endsWith(suffix))
            names.add(entry.name.slice(0, -suffix.length));
        }
      }
      for (const worktreeId of Array.from(names)) {
        if (canonicalScopes.has(worktreeId) || sealed(worktreeId)) continue;
        try {
          let candidate = false;
          try {
            const snapshot: unknown = JSON.parse(
              await readFile(join(dir, 'chats', `${worktreeId}.json`), 'utf8'),
            );
            if (record(snapshot) && Array.isArray(snapshot.tabs)) {
              candidate = snapshot.tabs.some(
                (tab: unknown) =>
                  record(tab) &&
                  ((record(tab.claudeTerminal) &&
                    ['running', 'starting'].includes(
                      String(tab.claudeTerminal.turnState),
                    )) ||
                    (Array.isArray(tab.messages) &&
                      tab.messages.some(
                        (message: unknown) =>
                          record(message) &&
                          Array.isArray(message.blocks) &&
                          message.blocks.some(
                            (block: unknown) =>
                              record(block) &&
                              block.type === 'turn_timer' &&
                              block.completedAt == null &&
                              (block.pausedAt == null ||
                                block.resumedAt != null),
                          ),
                      ))),
              );
            }
          } catch (error) {
            if (!(record(error) && error.code === 'ENOENT')) {
              candidate = true;
              result.errors.push(
                `Chat snapshot ${workspace.name}/${worktreeId}: ${String(error)}`,
              );
            }
          }
          const statuses = new Map<string, string>();
          try {
            const lines = createInterface({
              input: createReadStream(
                join(dir, 'chat-journals', `${worktreeId}.jsonl`),
              ),
              crlfDelay: Infinity,
            });
            for await (const line of lines) {
              let value: unknown;
              try {
                value = JSON.parse(line);
              } catch {
                continue;
              } // The repository handles a torn final record.
              if (!record(value) || !Array.isArray(value.mutations)) continue;
              for (const mutation of value.mutations as unknown[]) {
                if (!record(mutation)) continue;
                if (
                  mutation.type === 'runtime.patched' &&
                  typeof mutation.chatId === 'string' &&
                  record(mutation.runtime)
                )
                  statuses.set(
                    mutation.chatId,
                    String(mutation.runtime.status),
                  );
                if (
                  mutation.type === 'tab.removed' &&
                  typeof mutation.tabId === 'string'
                )
                  statuses.delete(mutation.tabId);
              }
            }
          } catch (error) {
            if (!(record(error) && error.code === 'ENOENT')) throw error;
          }
          if (
            candidate ||
            Array.from(statuses.values()).some((status) =>
              interruptedStatuses.has(status),
            )
          )
            result.chatScopes.push({
              projectId: workspace.name,
              worktreeId: worktreeIdForStorageKey(workspace.name, worktreeId),
            });
        } catch (error) {
          result.errors.push(
            `Chat recovery ${workspace.name}/${worktreeId}: ${String(error)}`,
          );
        }
      }
    }
  }
  const executions = await directories(executionsDir, result.errors);
  const cancellationIds = new Set(
    executions
      .filter((entry) => entry.name.endsWith('.cancel'))
      .map((entry) => entry.name.slice(0, -7)),
  );
  for (const entry of executions) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    try {
      const text = await readFile(join(executionsDir, entry.name), 'utf8');
      const state: unknown = JSON.parse(text);
      const executionId = entry.name.slice(0, -5);
      if (
        record(state) &&
        (['running', 'pending'].includes(String(state.status)) ||
          (state.status === 'paused' && cancellationIds.has(executionId)))
      )
        result.pipelineIds.push(executionId);
      if (
        text.includes('builtin/git-commit-push') &&
        (await exists(
          join(executionsDir, executionId, 'host', 'commit-hooks-pending.json'),
        ))
      )
        result.daemonCommitHookIds.push(executionId);
    } catch (error) {
      result.errors.push(`Pipeline recovery ${entry.name}: ${String(error)}`);
    }
  }
  return result;
}

/** Points this utility process's key seams at the lists under `workspacesRoot`. */
export function installScanWorktreeRowSource(
  workspacesRoot: string,
): () => void {
  return installWorktreeRowSource({
    worktreeListPath: (workspaceId) =>
      join(workspacesRoot, workspaceId, 'worktrees.json'),
  });
}
const workerChannel = connectExecutionHostChannel();
workerChannel?.once('message', (event: { data: unknown }) => {
  if (!isInterruptedWorkScanStartMessage(event.data)) {
    workerChannel.postMessage({
      error:
        'Invalid interrupted work scan message: expected roots to be a string array and executionsDir and workflowAssistantChatsDir to be strings',
    });
    return;
  }
  // The parent sends the workspaces root first; app workspaces have no lists.
  const [workspacesRoot] = event.data.roots;
  if (workspacesRoot !== undefined)
    installScanWorktreeRowSource(workspacesRoot);
  void scanInterruptedWork(
    event.data.roots,
    event.data.executionsDir,
    event.data.workflowAssistantChatsDir,
  ).then(
    (result) => workerChannel.postMessage({ result }),
    (error: unknown) => workerChannel.postMessage({ error: String(error) }),
  );
});
