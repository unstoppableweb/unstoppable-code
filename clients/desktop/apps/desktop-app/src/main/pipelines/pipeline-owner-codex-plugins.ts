import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import {
  WORKER_PIPELINE_OWNER_CODEX_PLUGIN_WARNING_MAX,
  WORKER_PIPELINE_OWNER_CODEX_PLUGIN_WARNINGS_MAX,
  type WorkerPipelineOwnerRequest,
  type WorkerPipelineOwnerResult,
} from '@canopy/protocol/canopy-core';
import {
  isCodexConfig,
  type CodexConfig,
} from '@canopy/execution-engine/lib/codex-model-config';
import { normalizePluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import {
  CODEX_MCP_STDIO_LAUNCHER_COMMAND,
  type CodexRuntimeService,
} from '@canopy/execution-engine/node/codex-runtime';
import { loadExecutionState } from '@canopy/execution-engine/node/pipelines/executor/execution-state';
import { loadPipelinePackageExecutionOverlay } from '@canopy/execution-engine/node/pipelines/package-runtime';
import type { PipelinePackageCapabilityOverlay } from '@canopy/execution-engine/types/pipeline';
import { getCodexRuntimeService } from '../codex/runtime-service';
import { getMcpHttpProxyService } from '../mcp/http-proxy-service';
import type { ResolvedPlugins } from '../plugins/plugin-resolver';
import { resolveCodexPipelinePlugins } from './codex-pipeline-prompt-ports';

type CodexPluginsRequest = Extract<
  WorkerPipelineOwnerRequest,
  { action: 'owner.codex.plugins' }
>;
type CodexPluginsResult = Extract<
  WorkerPipelineOwnerResult,
  { kind: 'codex.plugins' }
>;

export interface PipelineOwnerCodexPluginsRun {
  readonly executionId: string;
  readonly executionsDir?: string;
}

export interface PipelineOwnerCodexPluginsStep {
  readonly executionId: string;
  readonly projectId?: string;
  readonly worktreeId?: string;
}

const WITHDRAWN = 'The app stopped preparing this step.';
const FOREIGN_PACKAGE = "This workflow package isn't the one this run uses.";

async function runPackageOverlay(
  run: PipelineOwnerCodexPluginsRun,
  wanted: NonNullable<CodexPluginsRequest['package']>,
): Promise<PipelinePackageCapabilityOverlay> {
  const state =
    run.executionsDir === undefined
      ? null
      : await loadExecutionState(run.executionId, run.executionsDir);
  const overlay = await loadPipelinePackageExecutionOverlay(
    state?.pipeline_package_snapshot,
  );
  if (overlay?.packageDigest !== wanted.digest)
    throw new Error(FOREIGN_PACKAGE);
  const ids = new Set(wanted.resourceIds);
  const resources = overlay.resources.filter((resource) =>
    ids.has(resource.resourceId),
  );
  if (new Set(resources.map((entry) => entry.resourceId)).size !== ids.size)
    throw new Error(FOREIGN_PACKAGE);
  return { packageDigest: overlay.packageDigest, resources };
}

function reachableFromDaemon(servers: CodexConfig): CodexConfig {
  const temporary = tmpdir();
  return Object.fromEntries(
    Object.entries(servers).map(([name, server]) => [
      name,
      isCodexConfig(server) &&
      Array.isArray(server.args) &&
      server.args.includes(CODEX_MCP_STDIO_LAUNCHER_COMMAND)
        ? {
            ...server,
            env: { TMPDIR: temporary, TMP: temporary, TEMP: temporary },
          }
        : server,
    ]),
  );
}

type StdioRoutes = Pick<CodexRuntimeService, 'revokeStdioMcpRoutes'>;

function untilAborted<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = (): void => reject(new Error(WITHDRAWN));
    void pending
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', abort));
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
  });
}

function endSession(sessionId: string, runtime: StdioRoutes): void {
  getMcpHttpProxyService().unregisterRoutesForSession(sessionId);
  void runtime.revokeStdioMcpRoutes(sessionId).catch(() => undefined);
}

export class PipelineOwnerCodexPlugins {
  private readonly sessions = new Map<string, Map<string, StdioRoutes>>();

  constructor(private readonly run: PipelineOwnerCodexPluginsRun) {}

  async open(
    action: CodexPluginsRequest,
    routeSessionId: string,
    step: PipelineOwnerCodexPluginsStep,
    signal: AbortSignal,
  ): Promise<{
    readonly result: CodexPluginsResult;
    readonly mcpServers: CodexConfig;
  }> {
    const packageOverlay =
      action.package && (await runPackageOverlay(this.run, action.package));
    if (signal.aborted) throw new Error(WITHDRAWN);
    const runtime = getCodexRuntimeService();
    const sessionId = `${routeSessionId}:plugins:${randomUUID()}`;
    const resolving = resolveCodexPipelinePlugins(
      {
        ...step,
        ...(action.selections !== undefined && {
          pluginSelections: normalizePluginSelections(action.selections),
        }),
        ...(packageOverlay && { packageOverlay }),
      },
      routeSessionId,
      runtime,
      sessionId,
    );
    let resolved: ResolvedPlugins;
    try {
      resolved = await untilAborted(resolving, signal);
    } catch (error) {
      const end = (): void => endSession(sessionId, runtime);
      void resolving.then(end, end);
      throw error;
    }
    const sessions =
      this.sessions.get(routeSessionId) ?? new Map<string, StdioRoutes>();
    this.sessions.set(routeSessionId, sessions.set(sessionId, runtime));
    const proxy = getMcpHttpProxyService();
    const { codexMcpServers } = resolved;
    return {
      result: {
        kind: 'codex.plugins',
        resolved: {
          rootContentIds: resolved.selectedCapabilityRoots.map(({ id }) => id),
          mcpAuthorityIds:
            proxy.getCodexCapabilityAuthorityIds(codexMcpServers),
          legacyMcpAuthorityIds:
            proxy.getLegacyCodexCapabilityAuthorityIds(codexMcpServers),
          warnings: resolved.warnings
            .slice(0, WORKER_PIPELINE_OWNER_CODEX_PLUGIN_WARNINGS_MAX)
            .map((warning) =>
              warning.slice(0, WORKER_PIPELINE_OWNER_CODEX_PLUGIN_WARNING_MAX),
            ),
        },
      },
      mcpServers: reachableFromDaemon(codexMcpServers),
    };
  }

  release(routeSessionId: string): void {
    const sessions = this.sessions.get(routeSessionId);
    this.sessions.delete(routeSessionId);
    for (const [sessionId, runtime] of sessions ?? [])
      endSession(sessionId, runtime);
  }

  close(): void {
    for (const routeSessionId of [...this.sessions.keys()])
      this.release(routeSessionId);
  }
}
