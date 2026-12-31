import { randomUUID } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import type {
  ApprovalCheck,
  ApprovalRequestDetails,
} from '@canopy/desktop-shared/types';
import type { ExecutionSecretAudience } from '@canopy/core-runtime/node/execution-secrets';
import {
  AgentSecretToolError,
  agentSecretUseDenied,
  agentSecretUsePrompt,
} from '@canopy/execution-engine/node/canopy-tools/secret-tools';
import { requestChatApproval } from '../approvals/approval-session-registry';
import { getDesktopExecutionSecrets } from '../execution-secrets/owner';
import {
  chatSecretBindings,
  getChatSecretStore,
  type ChatSecretScope,
} from './chat-secret-store';

export type AgentSecretUseDetails = Extract<
  ApprovalRequestDetails,
  { kind: 'agent-secret-use' }
>;

export interface AgentSecretToolHost {
  scope: ChatSecretScope;
  root: string;
  agentName: string;
  stopTurn?: () => void;
  approve?: (details: AgentSecretUseDetails) => boolean;
}

export interface AgentSecretToolCallOptions {
  toolUseId?: string;
  signal?: AbortSignal;
}

export { AgentSecretToolError };

export const SECRET_STORE_DAMAGED_MESSAGE =
  'Secrets for this chat are unavailable; provide them again. Ask for them again with RequestSecrets.';

export async function missingSecretNames(
  scope: ChatSecretScope,
  names: readonly string[],
): Promise<string[]> {
  const unique = [...new Set(names)];
  const store = getChatSecretStore();
  const held = new Set(await store.heldNames(scope, unique));
  if (store.isDamaged())
    throw new AgentSecretToolError(SECRET_STORE_DAMAGED_MESSAGE);
  return unique.filter((name) => !held.has(name)).sort();
}

export async function approveSecretUse(
  host: AgentSecretToolHost,
  details: AgentSecretUseDetails,
  options: AgentSecretToolCallOptions,
): Promise<boolean> {
  if (host.approve) return host.approve(details);
  let asked = false;
  const check: ApprovalCheck = {
    kind: 'agent-secret-use',
    tool: details.tool,
    secretNames: [...details.secretNames],
  };
  const outcome = await requestChatApproval(
    host.scope.projectId,
    host.scope.worktreeId,
    host.scope.chatId,
    check,
    {
      ...agentSecretUsePrompt(host.agentName, details),
      details,
      onAwaitingUser: (): void => {
        asked = true;
      },
      ...(options.toolUseId ? { toolUseId: options.toolUseId } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    },
  );
  if (options.signal?.aborted)
    throw new AgentSecretToolError('The call was stopped before it ran.');
  if (outcome.decision !== 'allow' && outcome.stopTurn && host.stopTurn) {
    const stop = host.stopTurn;
    setImmediate(stop);
  }
  if (outcome.decision !== 'allow') throw agentSecretUseDenied(outcome.message);
  return asked && outcome.grantedByModeChange !== true;
}

export async function redeemChatSecrets(
  scope: ChatSecretScope,
  names: readonly string[],
  signal: AbortSignal,
): Promise<Map<string, string>> {
  const unique = [...new Set(names)];
  const bindings = chatSecretBindings(
    scope,
    Object.fromEntries(unique.map((name) => [name, name])),
  );
  const grants = getDesktopExecutionSecrets();
  const audience: ExecutionSecretAudience = {
    operation: 'agent.secret.use',
    key: randomUUID(),
  };
  const handle = grants.stage(audience, bindings);
  try {
    const redeemed = await grants.redeem({ audience, bindings }, signal);
    return new Map(Object.entries(redeemed.env));
  } catch {
    throw new AgentSecretToolError(
      "This chat's secrets couldn't be read. Ask for them again with RequestSecrets.",
    );
  } finally {
    handle.revoke();
  }
}

function inside(root: string, target: string): boolean {
  const path = relative(root, target);
  return (
    path === '' ||
    (path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path))
  );
}

export async function resolveToolRoot(root: string): Promise<string> {
  try {
    return await realpath(root);
  } catch {
    throw new AgentSecretToolError("This chat's folder is not available.");
  }
}

export async function resolveInside(
  root: string,
  path: string,
): Promise<string> {
  const target = resolve(root, path);
  if (!inside(root, target))
    throw new AgentSecretToolError('The path is outside this worktree.');
  let resolved: string;
  try {
    resolved = await realpath(target);
  } catch {
    throw new AgentSecretToolError(`${path} does not exist in this worktree.`);
  }
  if (!inside(root, resolved))
    throw new AgentSecretToolError('The path leads outside this worktree.');
  return resolved;
}

export async function resolveCommandDirectory(
  root: string,
  cwd: string | undefined,
): Promise<string> {
  const directory = await resolveInside(root, cwd ?? '.');
  const info = await stat(directory).catch(() => null);
  if (!info?.isDirectory())
    throw new AgentSecretToolError(`${cwd ?? '.'} is not a directory.`);
  return directory;
}
