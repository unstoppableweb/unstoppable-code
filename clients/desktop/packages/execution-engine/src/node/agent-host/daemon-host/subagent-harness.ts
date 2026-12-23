import {
  WORKER_AGENT_TURN_LAUNCH_FORMAT,
  WorkerAgentTurnRunParamsSchema,
} from '@canopy/protocol/canopy-core';
import {
  DAEMON_SUBAGENT_RUNNER,
  WORKER_AGENT_SUBAGENT_OUTPUT_LIMITS,
  type WorkerAgentSubagentOutput,
} from '@canopy/protocol/canopy-core/worker/agent-subagent-dispatch';
import type {
  DaemonAgentSubagentHarness,
  DaemonAgentTurnFrame,
  DaemonAgentTurnHarness,
} from './server';

function field(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null
    ? Reflect.get(value, key)
    : undefined;
}

/**
 * Collects a child's answer from its projected Codex frames: completed agent
 * messages and reasoning, in order, bounded. Tool calls, their input and
 * output, and provider errors never cross.
 */
export function createSubagentOutputCollector(): {
  readonly emit: (frame: DaemonAgentTurnFrame) => void;
  output(): WorkerAgentSubagentOutput;
} {
  const limits = WORKER_AGENT_SUBAGENT_OUTPUT_LIMITS;
  const items: WorkerAgentSubagentOutput['items'][number][] = [];
  let finalText = '';
  let truncated = false;
  const clip = (text: string, max: number): string => {
    if (text.length <= max) return text;
    truncated = true;
    return text.slice(0, max);
  };
  return {
    emit(frame) {
      if (frame.kind !== 'transcript') return;
      if (field(frame.payload, 'type') !== 'item.completed') return;
      const item = field(frame.payload, 'item');
      const kind = field(item, 'type');
      const text = field(item, 'text');
      if (typeof text !== 'string' || !text.trim()) return;
      if (kind !== 'agent_message' && kind !== 'reasoning') return;
      if (kind === 'agent_message')
        finalText = clip(text, limits.finalTextChars);
      if (items.length >= limits.items) {
        truncated = true;
        return;
      }
      items.push({
        type: kind === 'agent_message' ? 'text' : 'thinking',
        text: clip(text, limits.itemChars),
      });
    },
    output: () => ({ finalText, items: [...items], truncated }),
  };
}

/**
 * A fresh, native, read-only worktree child shares the serving host's runtime
 * and cwd verifier. Never resume the parent's conversation, inherit full
 * access, or silently enable a capability the child did not receive.
 */
export function createDaemonSubagentHarness(
  turns: DaemonAgentTurnHarness,
): DaemonAgentSubagentHarness {
  return {
    async run({ params, signal }) {
      const { launch, subagentRunId } = params;
      if (
        !launch ||
        signal.aborted ||
        params.harnessId !== DAEMON_SUBAGENT_RUNNER.harnessId ||
        launch.executionHarness !== DAEMON_SUBAGENT_RUNNER.harnessId ||
        launch.route.runnerRegistrationId !==
          DAEMON_SUBAGENT_RUNNER.runnerRegistrationId ||
        launch.route.runtimeKind !== DAEMON_SUBAGENT_RUNNER.runtimeKind ||
        launch.route.adapterVersion !== DAEMON_SUBAGENT_RUNNER.adapterVersion ||
        launch.session.providerSessionId ||
        launch.surface !== 'worktree-chat' ||
        launch.agent ||
        params.materializationId ||
        launch.billing.routes.length ||
        launch.task.isolation !== 'shared_worktree' ||
        launch.task.writePaths.length ||
        launch.task.allowNestedDelegation ||
        launch.approval.mode !== 'ask'
      )
        return 'failed';
      const projected = WorkerAgentTurnRunParamsSchema.safeParse({
        scope: params.scope,
        turnId: subagentRunId,
        turnRunId: subagentRunId,
        eventNamespace: 'initial',
        providerId: 'codex',
        model: launch.model.runtimeModelId,
        materializationId: null,
        launch: {
          format: WORKER_AGENT_TURN_LAUNCH_FORMAT,
          cwdRootId: launch.cwdRootId,
          repoId: launch.repoId,
          surface: 'worktree',
          executionHarness: 'codex',
          model: {
            selectedModelId: launch.model.selectedModelId,
            thinkingLevel: launch.model.thinkingLevel,
            speed: launch.model.fastMode ? 'fast' : 'standard',
            contextWindow: null,
          },
          mode: { planMode: false, codexProposalMode: null },
          approval: launch.approval,
          session: {
            providerSessionId: null,
            reconstructionSeedId: null,
            fork: null,
          },
          instructions: {
            systemPromptAppend: null,
            globalInstructionsBlock: null,
            globalInstructionsSnapshot: null,
          },
          capabilities: {
            applyGlobalPluginDefaults: false,
            deferredToolsAllowed: false,
            codeGraphToolsAdvertised: false,
            rtkEnabled: false,
          },
          delegation: null,
          codex: null,
          executionContext: launch.executionContext,
          billing: {
            routes: [],
            accountProxy: 'off',
            subscriptionOverride: null,
            requiredAccountProxyConnectionId: null,
          },
          prompt: { messageId: subagentRunId, blocks: launch.prompt.blocks },
        },
      });
      if (!projected.success || turns.refusal?.(projected.data))
        return 'failed';
      // Child frames never reach the parent turn's transcript channel: the
      // collector keeps the child's answer, and the result returns it to the
      // parent's broker. The child is never steered (no bindSteering).
      const collector = createSubagentOutputCollector();
      const status = await turns.run({
        params: projected.data,
        session: { providerSessionId: null },
        signal,
        accepted: () => undefined,
        emit: collector.emit,
      });
      return { status, output: collector.output() };
    },
  };
}
