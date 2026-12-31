import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  requestSecretsInputSchema,
  runWithSecretsInputSchema,
  writeSecretsFileInputSchema,
} from '@canopy/agent-actions';
import { buildChatSessionKey } from '@canopy/core-runtime/node/agent/session';
import { SecretToolUnavailableError } from '@canopy/execution-engine/node/canopy-tools/secret-tools';
import {
  type WorkerAgentSecretsAnswer,
  type WorkerAgentSecretsRequest,
  type WorkerAgentSecretsResult,
  type WorkerAgentSecretUse,
} from '@canopy/protocol/canopy-core';
import {
  ambientSecretModeChanged,
  openClaudeAmbientSecretEnv,
  runsCodexInFullAccess,
  type ClaudeAmbientSecretEnv,
} from '../agent-secrets/ambient-env';
import type { ChatSecretScope } from '../agent-secrets/chat-secret-store';
import {
  requestSecrets,
  secretToolAgentName,
} from '../agent-secrets/request-secrets';
import { runWithSecrets } from '../agent-secrets/run-with-secrets';
import {
  AgentSecretToolError,
  type AgentSecretToolHost,
  type AgentSecretUseDetails,
} from '../agent-secrets/secret-tool-host';
import { writeSecretsFile } from '../agent-secrets/write-secrets-file';
import {
  DAEMON_TURN_REQUEST_UNHIDDEN,
  runForDaemonTurn,
} from '../approvals/daemon-turn-requests';
import { getMainWindow } from '../lib/main-window-focus';

type Call<Op extends WorkerAgentSecretsRequest['call']['op']> = Extract<
  WorkerAgentSecretsRequest['call'],
  { op: Op }
>;

const TARGET_CHANGED =
  'What this tool would do changed while its approval request was open, so nothing ran. Try again to ask about it as it is now.';

class ApprovalNeededError extends Error {
  constructor(readonly use: WorkerAgentSecretUse) {
    super('This use of secrets needs an approval.');
  }
}

interface DaemonAmbientLaunch {
  readonly scope: ChatSecretScope;
  readonly env: ClaudeAmbientSecretEnv;
  readonly access: { full: boolean };
}

const ambientLaunches = new Map<string, DaemonAmbientLaunch>();

const ran = (result: WorkerAgentSecretsResult): WorkerAgentSecretsAnswer => ({
  outcome: 'result',
  result,
});

function useOf({
  tool,
  command,
  cwd,
  path,
  secretNames,
}: AgentSecretUseDetails): WorkerAgentSecretUse {
  return {
    tool,
    ...(command !== undefined && { command }),
    ...(cwd !== undefined && { cwd }),
    ...(path !== undefined && { path }),
    secretNames: [...secretNames],
  };
}

async function ask(
  scope: ChatSecretScope,
  call: Call<'ask'>,
  signal: AbortSignal,
): Promise<WorkerAgentSecretsAnswer> {
  const input = requestSecretsInputSchema.safeParse(call.input);
  if (!input.success) return { outcome: 'unavailable' };
  const { result, unhidden } = await runForDaemonTurn(scope, () =>
    requestSecrets(
      {
        scope,
        sessionKey: buildChatSessionKey(
          scope.projectId,
          scope.worktreeId,
          scope.chatId,
        ),
        getWindow: getMainWindow,
        providerType: call.provider ?? 'claude',
        getApprovalMode: () => call.approvalMode,
      },
      input.data,
      {
        signal,
        ...(call.toolUseId !== undefined && { toolUseId: call.toolUseId }),
      },
    ),
  );
  return unhidden
    ? { outcome: 'refused', message: DAEMON_TURN_REQUEST_UNHIDDEN }
    : ran(result);
}

async function use(
  scope: ChatSecretScope,
  call: Call<'use'>,
  signal: AbortSignal,
): Promise<WorkerAgentSecretsAnswer> {
  const host: AgentSecretToolHost = {
    scope,
    root: call.root,
    agentName: secretToolAgentName(call.provider ?? 'claude'),
    approve: (details) => {
      const wanted = useOf(details);
      if (!call.approved) throw new ApprovalNeededError(wanted);
      if (!isDeepStrictEqual(call.approved.use, wanted))
        throw new AgentSecretToolError(TARGET_CHANGED);
      return call.approved.byPerson;
    },
  };
  try {
    if (call.tool === 'RunWithSecrets') {
      const input = runWithSecretsInputSchema.safeParse(call.input);
      return input.success
        ? ran(await runWithSecrets(host, input.data, { signal }))
        : { outcome: 'unavailable' };
    }
    const input = writeSecretsFileInputSchema.safeParse(call.input);
    return input.success
      ? ran(await writeSecretsFile(host, input.data, { signal }))
      : { outcome: 'unavailable' };
  } catch (error) {
    if (error instanceof ApprovalNeededError)
      return { outcome: 'approval', use: error.use };
    if (error instanceof AgentSecretToolError)
      return { outcome: 'refused', message: error.message };
    if (error instanceof SecretToolUnavailableError)
      return { outcome: 'unavailable' };
    throw error;
  }
}

async function openAmbient(
  scope: ChatSecretScope,
  call: Call<'ambient.open'>,
  signal: AbortSignal,
): Promise<WorkerAgentSecretsAnswer> {
  const launchId = randomUUID();
  const access = { full: true };
  let opening = true;
  const env = await openClaudeAmbientSecretEnv({
    scope,
    getApprovalMode: () =>
      access.full && !(opening && signal.aborted) ? 'full-access' : 'ask',
    ...(call.inheritedEnvFile !== undefined && {
      inheritedEnvFile: call.inheritedEnvFile,
    }),
  });
  if (!env) return { outcome: 'unavailable' };
  if (signal.aborted) {
    await env.dispose();
    return { outcome: 'unavailable' };
  }
  opening = false;
  ambientLaunches.set(launchId, { scope, env, access });
  return {
    outcome: 'ambient',
    launchId,
    envFile: env.env.CLAUDE_ENV_FILE ?? '',
    valuesFile: env.valuesPath,
  };
}

async function closeAmbient(launchId: string): Promise<void> {
  const launch = ambientLaunches.get(launchId);
  ambientLaunches.delete(launchId);
  if (!launch) return;
  launch.access.full = false;
  await launch.env.dispose();
}

export function releaseDaemonAmbientSecrets(): void {
  for (const launchId of [...ambientLaunches.keys()])
    void closeAmbient(launchId).catch(() => undefined);
}

export async function forgetDaemonAmbientSecrets(
  answer: WorkerAgentSecretsAnswer,
): Promise<void> {
  if (answer.outcome === 'ambient') await closeAmbient(answer.launchId);
}

export async function answerDaemonAgentSecrets(
  { projectId, worktreeId, chatId, call }: WorkerAgentSecretsRequest,
  signal: AbortSignal,
): Promise<WorkerAgentSecretsAnswer> {
  const scope: ChatSecretScope = { projectId, worktreeId, chatId };
  if (call.op === 'ambient.codex' || call.op === 'ask' || call.op === 'use') {
    const { readHostedTurnSettings } =
      await import('./daemon-chat-hosted-turn-settings');
    const saved = await readHostedTurnSettings(scope, { askOnce: true });
    if (
      signal.aborted ||
      saved.status !== 'read' ||
      saved.unreadable.includes('providerType') ||
      (saved.stored.providerType ?? 'claude') !==
        (call.op === 'ambient.codex' ? 'codex' : (call.provider ?? 'claude'))
    )
      return { outcome: 'unavailable' };
    if (call.op === 'ambient.codex') {
      if (!(await runsCodexInFullAccess(scope, saved)) || signal.aborted)
        return { outcome: 'unavailable' };
      const { holdDaemonCodexSecrets } =
        await import('../agent-secrets/daemon-guard-feed');
      try {
        return (await holdDaemonCodexSecrets(scope, call.launchId, signal))
          ? { outcome: 'done' }
          : { outcome: 'unavailable' };
      } catch {
        return { outcome: 'unavailable' };
      }
    }
  }
  switch (call.op) {
    case 'ask':
      return ask(scope, call, signal);
    case 'use':
      return use(scope, call, signal);
    case 'ambient.open':
      return openAmbient(scope, call, signal);
    case 'ambient.mode': {
      const launch = ambientLaunches.get(call.launchId);
      if (!launch || !isDeepStrictEqual(launch.scope, scope))
        return { outcome: 'unavailable' };
      launch.access.full = call.fullAccess;
      await ambientSecretModeChanged(scope);
      return { outcome: 'done' };
    }
    case 'ambient.close':
      await closeAmbient(call.launchId);
      return { outcome: 'done' };
  }
}
