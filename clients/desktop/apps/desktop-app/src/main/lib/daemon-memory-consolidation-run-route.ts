import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  getEffectiveModelContextWindow,
  getListedModelContextWindow,
  type LocalMemoryScopeRequest,
} from '@canopy/desktop-shared/types';
import {
  MEMORY_GRANTS,
  type CanopyCallerDescriptor,
  type ExplorerMemoryTarget,
  type MemoryConsolidationRebuildResult,
  type MemoryConsolidationStatus,
  type WorkerPipelineHostRequest,
} from '@canopy/protocol/canopy-core';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import {
  daemonUnreachableReason,
  markUnreachable,
} from '../canopy-runtime/electron-daemon-connection';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { isDaemonOwnerClaimUnsupported } from '../canopy-runtime/electron-daemon-owner';
import {
  daemonWorktreeReadUnavailable,
  errorPayload,
} from '../canopy-runtime/electron-daemon-worktree-access';
import {
  explorerWriteInProcess,
  isLapsedLease,
  memoryRouteHostPlatform,
  servesReplicaRuns,
  toMemoryOperationError,
} from './daemon-memory-session';
import {
  ensureDaemonPipelineOwnerSettlement,
  setDaemonPipelineOwnerScopeHandler,
  type DaemonPipelineOwnerAnswer,
} from '../pipelines/daemon-pipeline-owner';
import {
  BACKGROUND_HELPER_PRIORITIES,
  enqueueBackgroundHelperTask,
} from './background-helper-queue';
import { generateStructuredOutput } from '../memory/local/consolidation-task';
import {
  ImportRestageRefusedError,
  prepareRestagedImportSource,
} from '../memory/local/import-restage';
import { resolveQueuedRunModel } from '../memory/local/manual-consolidation-trigger';
import { localMemoryScopeDir } from '../memory/local/scope-resolver';
import {
  assertBotMemoryAdmitted,
  BotMemoryUnavailableError,
} from '../memory/local/policy';
import {
  isCurrentBotsGateGeneration,
  syncEffectiveBotsGateForDaemon,
} from './daemon-bots-route';
import {
  assertOnDeviceBotMemoryModel,
  BOT_MEMORY_MODEL_UNAVAILABLE_REASON,
} from '../memory/local/structured-helper';

/**
 * Electron main's memory consolidation run and rebuild route on core-daemon
 * (CAN-9910 M2b). Sends user, project (device-local or the account replica)
 * and Bot runs/rebuilds to the daemon on macOS, Linux and Windows (PR2), and
 * settles helper/model/restage callbacks on `worker.pipeline.hostRequests`
 * in scope `core:memory-consolidation`.
 */
export const DAEMON_MEMORY_CONSOLIDATION_RUN_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

const OWNER_SCOPE = 'core:memory-consolidation';
const MAX_OWNER_CONTEXT_WINDOW = 100_000_000;
const ownerOk = (
  value: Extract<
    DaemonPipelineOwnerAnswer['result'],
    { status: 'owner' }
  >['value'],
): DaemonPipelineOwnerAnswer => ({ result: { status: 'owner', value } });
const ownerFailure = (message: string): DaemonPipelineOwnerAnswer => ({
  result: { status: 'failure', failureReason: null, message, outputs: {} },
});
const helperResult = (
  status: 'ok' | 'no_billing_source' | 'refused' | 'error',
  extra: {
    valueJson?: string;
    refusalResult?: 'skipped' | 'failed';
    message?: string;
  },
): DaemonPipelineOwnerAnswer =>
  ownerOk({ kind: 'memory.consolidation.runHelper', status, ...extra });
const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

function parseJsonObject(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? Object.fromEntries(Object.entries(parsed))
      : null;
  } catch {
    return null;
  }
}

const targetToScope = (
  target: ExplorerMemoryTarget,
): LocalMemoryScopeRequest =>
  target.scope === 'user' ? { scope: 'user' } : target;

/**
 * A daemon Bot run is admitted again here for each model and helper request
 * (CAN-8146, CAN-9910 PR2); a refusal ends the run as skipped.
 */
async function botRefusal(
  target: ExplorerMemoryTarget,
): Promise<string | null> {
  if (target.scope !== 'bot') return null;
  try {
    await assertBotMemoryAdmitted(target.botId);
    return null;
  } catch (error) {
    return errorText(error);
  }
}

// The local scheduler already owns a serial helper slot while waiting for
// leased consolidation. Queuing its callback behind itself would deadlock.
const admittedReplicas = new Set<string>();
export async function inReplicaHelperSlot<T>(
  dir: string,
  work: () => Promise<T>,
): Promise<T> {
  if (admittedReplicas.has(dir))
    throw new Error('Memory consolidation is busy');
  admittedReplicas.add(dir);
  try {
    return await work();
  } finally {
    admittedReplicas.delete(dir);
  }
}

async function handleMemoryConsolidationOwnerRequest(
  envelope: WorkerPipelineHostRequest,
  signal: AbortSignal,
): Promise<DaemonPipelineOwnerAnswer> {
  const req = envelope.request;
  try {
    if (req.action === 'owner.memory.consolidation.resolveModel') {
      const refused = await botRefusal(req.target);
      if (refused !== null)
        return ownerOk({
          kind: 'memory.consolidation.resolveModel',
          status: 'refused',
          refusalResult: 'skipped',
          refusalReason: refused,
        });
      const resolved = await resolveQueuedRunModel(targetToScope(req.target));
      if ('refusal' in resolved) {
        return ownerOk({
          kind: 'memory.consolidation.resolveModel',
          status: 'refused',
          refusalResult:
            resolved.refusal.result === 'skipped' ? 'skipped' : 'failed',
          refusalReason: resolved.refusal.reason ?? resolved.refusal.result,
        });
      }
      const { model, thinkingLevel, modelConfig } = resolved.helperModel;
      // Bot memory only goes to an on-device model (CAN-8146).
      if (req.target.scope === 'bot')
        try {
          await assertOnDeviceBotMemoryModel(model);
        } catch {
          return ownerOk({
            kind: 'memory.consolidation.resolveModel',
            status: 'refused',
            refusalResult: 'skipped',
            refusalReason: BOT_MEMORY_MODEL_UNAVAILABLE_REASON,
          });
        }
      // The daemon budgets each consolidation call to this window
      // (CAN-10328). The route isn't resolved until the helper runs, and an
      // AI-credits route may run the model on a gateway with a smaller
      // window, so this deliberately takes the smaller of the two. The
      // protocol accepts at most 100M tokens.
      const windows = [
        getListedModelContextWindow(model),
        getEffectiveModelContextWindow(model, true),
      ].filter((value): value is number => value !== undefined && value > 0);
      const contextWindow =
        windows.length > 0
          ? Math.min(...windows, MAX_OWNER_CONTEXT_WINDOW)
          : undefined;
      return ownerOk({
        kind: 'memory.consolidation.resolveModel',
        status: 'ready',
        model,
        thinkingLevel,
        ...(modelConfig !== undefined
          ? { modelConfigJson: JSON.stringify(modelConfig) }
          : {}),
        ...(contextWindow !== undefined
          ? { contextWindow: Math.floor(contextWindow) }
          : {}),
      });
    }

    if (req.action === 'owner.memory.consolidation.runHelper') {
      const schema = parseJsonObject(req.schemaJson);
      const resultValidationSchema =
        req.resultValidationSchemaJson !== undefined
          ? parseJsonObject(req.resultValidationSchemaJson)
          : undefined;
      if (
        !schema ||
        (req.resultValidationSchemaJson !== undefined &&
          !resultValidationSchema)
      ) {
        return helperResult('error', {
          message: 'Invalid consolidation helper schema.',
        });
      }
      const scope = targetToScope(req.target);
      // A Bot folder makes the helper prove its route on-device (onDeviceOnly).
      const scopeDir = localMemoryScopeDir(scope);
      const workspaceId =
        req.target.scope === 'workspace' ? req.target.workspaceId : undefined;
      const task = async (): Promise<DaemonPipelineOwnerAnswer> => {
        if (signal.aborted)
          return helperResult('error', { message: 'aborted' });
        const refused = await botRefusal(req.target);
        if (refused !== null)
          return helperResult('refused', {
            refusalResult: 'skipped',
            message: refused,
          });
        const resolved = await resolveQueuedRunModel(scope);
        if ('refusal' in resolved) {
          return helperResult('refused', {
            refusalResult:
              resolved.refusal.result === 'skipped' ? 'skipped' : 'failed',
            message: resolved.refusal.reason ?? resolved.refusal.result,
          });
        }
        const { model, thinkingLevel, modelConfig } = resolved.helperModel;
        try {
          const res = await generateStructuredOutput<unknown>(
            {
              purpose: req.purpose,
              systemPrompt: req.systemPrompt,
              userMessage: req.userMessage,
              schema,
              ...(resultValidationSchema ? { resultValidationSchema } : {}),
              isResult: (value): value is unknown => value !== undefined,
            },
            {
              scopeDir,
              model,
              thinkingLevel,
              ...(modelConfig !== undefined ? { modelConfig } : {}),
              ...(workspaceId !== undefined ? { workspaceId } : {}),
              signal,
            },
          );
          res.settle?.('success');
          return helperResult('ok', { valueJson: JSON.stringify(res.value) });
        } catch (error) {
          return helperResult(
            error instanceof Error &&
              error.name === 'HelperNoBillingSourceError'
              ? 'no_billing_source'
              : 'error',
            { message: errorText(error) },
          );
        }
      };
      if (admittedReplicas.has(scopeDir)) return await task();
      return await enqueueBackgroundHelperTask({
        priority: BACKGROUND_HELPER_PRIORITIES.memoryConsolidation,
        task,
      });
    }

    if (req.action === 'owner.memory.consolidation.restageImport') {
      if (signal.aborted) {
        return ownerOk({
          kind: 'memory.consolidation.restageImport',
          ok: false,
          refusalKind: 'error',
          message: 'aborted',
        });
      }
      const scope = targetToScope(req.target);
      try {
        const { entry, stagedContent } = await prepareRestagedImportSource({
          scopeDir: localMemoryScopeDir(scope),
          target: scope,
          sourcePath: req.sourcePath,
          previous: req.previous,
        });
        if (signal.aborted) {
          return ownerOk({
            kind: 'memory.consolidation.restageImport',
            ok: false,
            refusalKind: 'error',
            message: 'aborted',
          });
        }
        return ownerOk({
          kind: 'memory.consolidation.restageImport',
          ok: true,
          entry,
          stagedContent,
        });
      } catch (error) {
        return ownerOk({
          kind: 'memory.consolidation.restageImport',
          ok: false,
          refusalKind:
            error instanceof ImportRestageRefusedError ? error.kind : 'error',
          message: errorText(error),
        });
      }
    }

    return ownerFailure(`Unsupported owner action: ${req.action}`);
  } catch (error) {
    return ownerFailure(errorText(error));
  }
}

let ownerHandlerRegistered = false;
const owner = new AbortController();

async function consolidationSession(): Promise<ElectronDaemonClient> {
  getElectronDaemonHealth().setConsumerEnabled(
    'memory_consolidation_run',
    true,
  );
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
    await ensureMemoryHelper();
  } catch (error) {
    // A reachable peer may not serve the owner stream.
    if (errorPayload(error)?.kind === 'capability_unavailable') throw error;
    throw markUnreachable(error, 'host_unavailable');
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:memory-consolidation-run',
    authorityId,
    interfaceKind: 'desktop',
    grants: [MEMORY_GRANTS.read, MEMORY_GRANTS.write],
  };
  return (await getElectronDaemonConnections().get(caller, owner.signal))
    .client;
}

async function withDaemonConsolidationRun<T>(
  call: (session: ElectronDaemonClient) => Promise<T>,
  inProcess: () => Promise<T>,
  failClosed: boolean,
  bot: boolean,
): Promise<T> {
  const platform = memoryRouteHostPlatform();
  if (!platform || !DAEMON_MEMORY_CONSOLIDATION_RUN_PLATFORMS[platform])
    return inProcess();
  const health = getElectronDaemonHealth();
  if (health.isLatched()) {
    if (failClosed) throw daemonWorktreeReadUnavailable();
    return inProcess();
  }
  let session: ElectronDaemonClient | undefined;
  try {
    const acquired = await consolidationSession();
    if (failClosed && acquired.signal.aborted) {
      health.noteFallback('memory_consolidation_run', 'connection_lost');
      throw daemonWorktreeReadUnavailable();
    }
    session = acquired;
    return await call(session);
  } catch (error) {
    // A lost reply can follow a commit. Only acquisition is safe to retry.
    if (session?.signal.aborted)
      throw toMemoryOperationError(markUnreachable(error, 'connection_lost'));
    // Attach tags even a live peer's missing claim operation as start_failed.
    // Handle it for both local and bridge callers so it never latches health.
    if (!session && isDaemonOwnerClaimUnsupported(error)) return inProcess();
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      if (reason === 'connection_lost' && (session || !failClosed))
        throw toMemoryOperationError(error);
      health.noteFallback('memory_consolidation_run', reason);
      if (failClosed) throw daemonWorktreeReadUnavailable();
    } else {
      // A Bot refusal the daemon delivered is final, as in the Explorer.
      if (bot || !explorerWriteInProcess(error))
        throw toMemoryOperationError(error);
      if (failClosed && isLapsedLease(error))
        throw daemonWorktreeReadUnavailable();
    }
    return inProcess();
  }
}

/**
 * The params binding for one run or rebuild. An account replica or a Bot is
 * sent only to a daemon that advertises revision 2, which would otherwise
 * serve device-local memory or skip the live Bot check. A Bot carries the
 * Labs generation main acknowledged; the daemon confirms it before each
 * commit, as for Explorer writes.
 */
async function runBinding(
  session: ElectronDaemonClient,
  operation: string,
  target: ExplorerMemoryTarget,
  replica: boolean,
): Promise<{ botGateGeneration?: string }> {
  if (!replica && target.scope !== 'bot') return {};
  if (!servesReplicaRuns(session, operation))
    throw daemonWorktreeReadUnavailable();
  if (target.scope !== 'bot') return {};
  const generation = await syncEffectiveBotsGateForDaemon();
  if (!generation || !isCurrentBotsGateGeneration(generation))
    throw new BotMemoryUnavailableError();
  return { botGateGeneration: generation };
}

export const consolidateMemoryInDaemon = (
  target: ExplorerMemoryTarget,
  request: { idempotencyKey: string; replica?: boolean },
  inProcess: () => Promise<MemoryConsolidationStatus>,
  failClosed = false,
): Promise<MemoryConsolidationStatus> =>
  withDaemonConsolidationRun(
    async (session) =>
      session.instruction('core.memory.consolidation.run', {
        target,
        ...(await runBinding(
          session,
          'core.memory.consolidation.run',
          target,
          request.replica === true,
        )),
        _meta: { idempotencyKey: request.idempotencyKey },
      }),
    inProcess,
    failClosed,
    target.scope === 'bot',
  );

export const rebuildMemoryInDaemon = (
  target: ExplorerMemoryTarget,
  request: {
    expectedRevision: string;
    idempotencyKey: string;
    replica?: boolean;
  },
  inProcess: () => Promise<MemoryConsolidationRebuildResult>,
  failClosed = false,
): Promise<MemoryConsolidationRebuildResult> =>
  withDaemonConsolidationRun(
    async (session) =>
      session.instruction('core.memory.consolidation.rebuild', {
        target,
        ...(await runBinding(
          session,
          'core.memory.consolidation.rebuild',
          target,
          request.replica === true,
        )),
        expectedRevision: request.expectedRevision,
        _meta: { idempotencyKey: request.idempotencyKey },
      }),
    inProcess,
    failClosed,
    target.scope === 'bot',
  );

export async function ensureMemoryHelper(): Promise<void> {
  if (!ownerHandlerRegistered) {
    setDaemonPipelineOwnerScopeHandler(
      OWNER_SCOPE,
      handleMemoryConsolidationOwnerRequest,
    );
    ownerHandlerRegistered = true;
  }
  await ensureDaemonPipelineOwnerSettlement();
}
