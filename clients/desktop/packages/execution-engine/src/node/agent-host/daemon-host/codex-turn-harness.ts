import { createHash } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import {
  codexParentDelegation,
  codexSessionShape,
  hostedCodexTurnRefusal,
} from '@canopy/core-runtime/node/agent/daemon-host-protocol';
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
import {
  PARENT_DELEGATION_CAPABILITY_SNAPSHOT_ID,
  parentDynamicTools,
  parentToolPolicy,
} from './parent-tools';

/*
 * The daemon agent host's Codex turn harness (CAN-9909 G0-3a): one Codex
 * thread per turn, new or resumed (G0-4a P2), on this host's own Codex runtime, in the narrow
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
 * A turn that names a thread resumes it (G0-4a P2), never while a turn on
 * it may still run (`refuseWhileStopping`); a failed resume fails the turn.
 * One run at a time holds a thread (P2a): a run claims the thread it names
 * before it resumes, or the thread it starts before its turn, and releases
 * the claim only once it settles. A run naming a claimed thread fails
 * without touching it, so neither a concurrent resume nor a resend after a
 * Stop reaches a turn the holder may still run.
 *
 * CAN-9909 B5a: a new thread of an admitted Codex parent carries the
 * daemon's delegation tools under one family snapshot id. A resume keeps the
 * snapshot the thread's lease records, so a mode or Subagents change never
 * strands the chat: a delegating thread resumes with the run's current tools
 * answered by the daemon, or with none answered (the runtime refuses each
 * call) when the run is offered none. Any other thread resumes without
 * tools, as before B5a; a lease the harness did not write keeps the
 * runtime's own refusal.
 */

export const DAEMON_CODEX_TURN_REFUSED_MESSAGE =
  'The daemon agent host serves only Codex worktree turns in the narrow shape.';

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
  /** The snapshot id a thread's capability lease records, or null. */
  readonly threadCapabilitySnapshot?: (
    threadId: string,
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

interface Held {
  threadId: string | null;
}

export function createCodexTurnHarness(
  options: CodexTurnHarnessOptions,
): DaemonAgentTurnHarness {
  const claimed = new Set<string>();
  const claim = (threadId: string, held: Held): boolean => {
    if (claimed.has(threadId)) return false;
    claimed.add(threadId);
    held.threadId = threadId;
    return true;
  };
  const turns = {
    async run(
      {
        params,
        session,
        signal,
        emit,
        accepted,
        bindSteering,
        delegation,
      }: Parameters<DaemonAgentTurnHarness['run']>[0],
      held: Held,
    ): Promise<'completed' | 'failed'> {
      const { launch, model } = params;
      // The resolved session must agree with the launch.
      if (
        hostedCodexTurnRefusal(params) !== null ||
        !launch ||
        !model ||
        !codexSessionShape(launch.session) ||
        session.providerSessionId !== launch.session.providerSessionId
      )
        return 'failed';
      const source = launch.session.providerSessionId;
      if (source !== null && !claim(source, held)) return 'failed';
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
      // CAN-9909 B5a: an admitted Codex parent gets the daemon's delegation
      // tools; no answer, or none, runs without them. A resumed thread keeps
      // the tools it started with, so its lease decides (see above).
      const recorded =
        source === null
          ? null
          : await (
              options.threadCapabilitySnapshot?.(source) ??
              Promise.resolve(null)
            ).catch(() => null);
      const delegating =
        source === null ||
        recorded === PARENT_DELEGATION_CAPABILITY_SNAPSHOT_ID;
      const parentTools =
        delegating && delegation && codexParentDelegation(launch)
          ? await delegation.open(signal).catch(() => null)
          : null;
      const delegationTools = parentTools
        ? parentDynamicTools(parentTools.tools)
        : null;
      if (signal.aborted) return 'failed';
      const capabilitySnapshotId = (
        source === null ? delegationTools !== null : delegating
      )
        ? PARENT_DELEGATION_CAPABILITY_SNAPSHOT_ID
        : NO_CAPABILITIES_SNAPSHOT_ID;
      const instructions = [
        source === null ? launch.instructions.globalInstructionsBlock : null,
        launch.instructions.systemPromptAppend,
        delegationTools ? (parentTools?.guidance ?? null) : null,
      ].filter((text): text is string => !!text);
      const { speed, thinkingLevel } = launch.model;
      const thread: Parameters<CodexRuntimeService['startThread']>[0] = {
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
          approvalsReviewer: 'user',
          // The runtime confines read-only to the host's denied paths.
          sandbox: fullAccess ? 'danger-full-access' : 'read-only',
          ...(instructions.length > 0 && {
            developerInstructions: instructions.join('\n\n'),
          }),
          config: {
            ...applyCodexMultiAgentConfig({}, { enabled: false }),
            'features.goals': false,
            mcp_servers: {},
            ...codexNativeMemoryThreadConfig(false),
          },
          ...(source === null && {
            dynamicTools: delegationTools ?? [],
            selectedCapabilityRoots: [],
            experimentalRawEvents: false,
          }),
        },
        capabilitySnapshotId,
        capabilityLeaseKind: 'persisted-chat',
        profile,
      };
      const handle =
        source === null
          ? await options.runtime().startThread(thread)
          : await options.runtime().resumeThread({
              ...thread,
              params: { ...thread.params, threadId: source },
              refuseWhileStopping: true,
              // A Stop before the write sends nothing.
              stopSignal: signal,
            });
      const { threadId } = handle;
      // A resume continues the named thread or nothing; a started thread is
      // claimed before its turn. A Stop during either starts no turn.
      if (
        (source === null ? !claim(threadId, held) : threadId !== source) ||
        signal.aborted
      ) {
        await handle.unsubscribe().catch(() => undefined);
        return 'failed';
      }
      let taken = false;
      // The running turn's id is its steering generation (CAN-9909 S1). The
      // thread has no withdrawal, so a withdraw answers unsupported.
      let turnId: string | undefined;
      bindSteering?.({
        // The sandbox is fixed at turn/start. As in the desktop thread client,
        // a downgrade out of full access must interrupt before acknowledging.
        setApprovalMode: async (mode) => {
          if (signal.aborted) throw new Error('No live turn.');
          if (fullAccess && mode !== 'full-access') await handle.interrupt();
          else if (!fullAccess && mode === 'full-access')
            throw new Error('Changing the sandbox requires a new turn.');
        },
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
          approvalsReviewer: 'user',
          ...(isThinkingLevel(thinkingLevel) && {
            effort: mapThinkingToReasoningEffort(thinkingLevel, model),
          }),
          onEvent,
          signal,
          ...(delegationTools &&
            delegation && {
              hostToolPolicy: parentToolPolicy(delegationTools, delegation),
            }),
        });
        return taken && outcome.status === 'completed' ? 'completed' : 'failed';
      } finally {
        await handle.unsubscribe().catch(() => undefined);
      }
    },
  };
  return {
    refusal: (params) => {
      const refusal = hostedCodexTurnRefusal(params);
      return refusal && `${DAEMON_CODEX_TURN_REFUSED_MESSAGE} (${refusal})`;
    },
    async run(input) {
      const held: Held = { threadId: null };
      try {
        return await turns.run(input, held);
      } finally {
        if (held.threadId !== null) claimed.delete(held.threadId);
      }
    },
  };
}
