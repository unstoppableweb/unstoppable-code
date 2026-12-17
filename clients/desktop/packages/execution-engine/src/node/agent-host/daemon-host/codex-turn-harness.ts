import { createHash } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { hostedCodexTurnRefusal } from '@canopy/core-runtime/node/agent/daemon-host-protocol';
import {
  WORKER_AGENT_TURN_PAYLOAD_MAX_BYTES,
  type WorkerAgentTurnScope,
} from '@canopy/protocol/canopy-core';
import { isThinkingLevel } from '@canopy/protocol/thinking';
import {
  codexServiceTierForSpeed,
  mapThinkingToReasoningEffort,
} from '../../../lib/codex-model-config';
import { applyCodexMultiAgentConfig } from '../../../lib/codex-multi-agent';
import { resolveCodexMockAppServerOverride } from '../../e2e-mock-env';
import { codexNativeMemoryThreadConfig } from '../../lib/native-memory';
import {
  sanitizeCodexSpawnEnvironment,
  type CodexSpawnProfileRequest,
} from '../../codex-runtime/profile';
import type { CodexRuntimeService } from '../../codex-runtime/runtime-service';
import {
  projectCodexRuntimeEvent,
  type CodexRuntimeEvent,
} from '../../codex-runtime/thread-handle';
import type { DaemonAgentTurnHarness } from './server';

/*
 * The daemon agent host's Codex turn harness (CAN-9909 G0-3a): one new
 * Codex thread per turn, on this host's own Codex runtime, in the narrow
 * shape `hostedCodexTurnRefusal` admits. The host refuses every other turn
 * before ready. App-server notifications for the thread become transcript
 * frames in the Codex JSONL shape (`projectCodexRuntimeEvent`, as pipeline
 * transcripts use); the turn counts as accepted on the thread's
 * `turn/started`, the provider's own ack of the prompt.
 *
 * The app-server runs on the `agent` spawn profile: the filtered agent env
 * and the host's home values, never the daemon's own env or Canopy's
 * managed secrets (the launch already proved none exist, gates 5-7). Ask
 * and Auto run in the confined read-only sandbox, whose escalations this
 * slice declines (no approval bridge is composed: the runtime's fail-closed
 * default); Full access runs as main runs it. The working directory is the
 * launch's root, re-resolved here and checked as the launch checked it.
 */

export const DAEMON_CODEX_TURN_REFUSED_MESSAGE =
  'The daemon agent host serves only new Codex worktree turns in the narrow shape.';

export interface CodexTurnHarnessOptions {
  /** This host's Codex runtime. */
  readonly runtime: () => CodexRuntimeService;
  /** The filtered agent env the daemon launched this host with. */
  readonly environment: Readonly<Record<string, string>>;
  /** The daemon's resolution of a worker root id, or null. */
  readonly resolveCwd: (
    scope: WorkerAgentTurnScope,
    cwdRootId: string,
  ) => Promise<string | null>;
}

/** An absolute, real directory path, as gate 4 bound it, or null. */
export async function verifiedCwd(path: string | null): Promise<string | null> {
  if (!path || !isAbsolute(path)) return null;
  const stat = await lstat(path).catch(() => undefined);
  if (!stat?.isDirectory()) return null;
  return (await realpath(path).catch(() => undefined)) === path ? path : null;
}

function fits(payload: unknown): boolean {
  try {
    return (
      Buffer.byteLength(JSON.stringify(payload) ?? 'null') <=
      WORKER_AGENT_TURN_PAYLOAD_MAX_BYTES
    );
  } catch {
    return false;
  }
}

const NO_CAPABILITIES_SNAPSHOT_ID = createHash('sha256')
  .update(JSON.stringify({ roots: [], mcpServers: {}, dynamicTools: [] }))
  .digest('hex');

export function createCodexTurnHarness(
  options: CodexTurnHarnessOptions,
): DaemonAgentTurnHarness {
  return {
    refusal: (params) => {
      const refusal = hostedCodexTurnRefusal(params);
      return refusal && `${DAEMON_CODEX_TURN_REFUSED_MESSAGE} (${refusal})`;
    },
    async run({ params, session, signal, emit, accepted, bindSteering }) {
      const { launch, model } = params;
      // New threads only: the resolved session must agree with the launch.
      if (
        hostedCodexTurnRefusal(params) !== null ||
        session.providerSessionId !== null ||
        !launch ||
        !model
      )
        return 'failed';
      const cwd = await verifiedCwd(
        await options
          .resolveCwd(params.scope, launch.cwdRootId)
          .catch(() => null),
      );
      if (!cwd || signal.aborted) return 'failed';
      const mock = resolveCodexMockAppServerOverride();
      const profile: CodexSpawnProfileRequest = {
        environmentPolicy: 'agent',
        environment: {
          ...sanitizeCodexSpawnEnvironment({ ...options.environment }),
          ...mock?.env,
        },
        configArgs: mock?.configArgs ?? [],
        ...(mock && { mockProviderId: 'canopy-e2e' }),
        includeCanopySecrets: false,
        threadOnlyProviderBaseUrl: true,
      };
      const fullAccess = launch.approval.mode === 'full-access';
      const instructions = [
        launch.instructions.globalInstructionsBlock,
        launch.instructions.systemPromptAppend,
      ].filter((text): text is string => !!text);
      const { speed, thinkingLevel } = launch.model;
      const handle = await options.runtime().startThread({
        params: {
          cwd,
          model,
          serviceTier: codexServiceTierForSpeed(speed ?? 'standard'),
          approvalPolicy: fullAccess
            ? 'never'
            : {
                granular: {
                  sandbox_approval: true,
                  rules: true,
                  skill_approval: true,
                  request_permissions: true,
                  mcp_elicitations: true,
                },
              },
          // The runtime confines read-only to the host's denied paths.
          sandbox: fullAccess ? 'danger-full-access' : 'read-only',
          ...(instructions.length > 0 && {
            developerInstructions: instructions.join('\n\n'),
          }),
          config: {
            ...applyCodexMultiAgentConfig({}, { enabled: false }),
            mcp_servers: {},
            ...codexNativeMemoryThreadConfig(false),
          },
          dynamicTools: [],
          selectedCapabilityRoots: [],
          experimentalRawEvents: false,
        },
        capabilitySnapshotId: NO_CAPABILITIES_SNAPSHOT_ID,
        capabilityLeaseKind: 'persisted-chat',
        profile,
      });
      const { threadId } = handle;
      let taken = false;
      // The running turn's id is its steering generation (CAN-9909 S1). The
      // thread has no withdrawal, so a withdraw answers unsupported.
      let turnId: string | undefined;
      bindSteering?.({
        target: () => ({ sessionId: threadId, ...(turnId && { turnId }) }),
        steer: ({ text, attemptId, target }) =>
          handle.submitSteeringInput(text, attemptId, target?.turnId ?? turnId),
      });
      const onEvent = ({ method, params: body }: CodexRuntimeEvent): void => {
        if (body.threadId !== threadId) return;
        if (!taken && method === 'turn/started') {
          taken = true;
          accepted();
          emit({
            kind: 'transcript',
            terminal: false,
            payload: { type: 'thread.started', thread_id: threadId },
          });
          const id: unknown = Reflect.get(Object(body.turn), 'id');
          turnId = typeof id === 'string' && id.length > 0 ? id : undefined;
          const caps = { steer: true, withdraw: false, interrupt: false };
          if (turnId)
            emit({
              kind: 'steering',
              provider: 'codex',
              generation: turnId,
              ...caps,
            });
        }
        if (!taken) return;
        const payload = projectCodexRuntimeEvent({ method, params: body });
        const terminal =
          payload.type === 'turn.completed' || payload.type === 'turn.failed';
        if (terminal || fits(payload))
          emit({ kind: 'transcript', terminal, payload });
      };
      try {
        const outcome = await handle.runTurn({
          input: launch.prompt.blocks.flatMap((block) =>
            block.type === 'text'
              ? [{ type: 'text' as const, text: block.text, text_elements: [] }]
              : [],
          ),
          ...(isThinkingLevel(thinkingLevel) && {
            effort: mapThinkingToReasoningEffort(thinkingLevel, model),
          }),
          onEvent,
          signal,
        });
        return taken && outcome.status === 'completed' ? 'completed' : 'failed';
      } finally {
        await handle.unsubscribe().catch(() => undefined);
      }
    },
  };
}
