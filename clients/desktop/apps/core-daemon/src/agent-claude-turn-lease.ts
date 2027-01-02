import type {
  WorkerAgentTurnLaunch,
  WorkerAgentTurnRoutingRoute,
  WorkerAgentTurnRunParams,
} from '@canopy/protocol/canopy-core';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import type { DaemonTurnLeaseHold } from './chat-turn-credentials';
import type { OllamaTurnInvocation } from './agent-ollama-turns';
import { isOllamaTurn } from './chat-turn-provider';
import type { DaemonClaudeFolder } from './claude-folder';

export interface DaemonClaudeLeaseSource {
  readonly routeEnv?: (
    turnRunId: string,
  ) => Readonly<Record<string, string>> | undefined;
  readonly routeLease?: (
    turnRunId: string,
  ) => { readonly leaseId: string; readonly sdkModel?: string } | undefined;
  readonly holdLease?: (turnRunId: string) => DaemonTurnLeaseHold | undefined;
  readonly claudeFolder?: (turnRunId: string) => DaemonClaudeFolder | undefined;
  readonly nativeModel?: (model: string) => boolean;
  readonly ollamaTurn?: (turnRunId: string) => OllamaTurnInvocation | undefined;
}

export type ClaudeTurnRoute = WorkerAgentTurnRoutingRoute | 'ollama';
export type ClaudeLeasedRoute = Exclude<ClaudeTurnRoute, 'native_subscription'>;

export interface ClaudeTurnPayer {
  readonly route: ClaudeTurnRoute;
  readonly leasedRoute?: ClaudeLeasedRoute;
  readonly leaseId?: string;
  readonly sdkModel?: string;
  readonly routeEnv?: Readonly<Record<string, string>>;
  readonly owner: WorkOwner;
  readonly workContext: string | null;
  readonly claudeFolder?: DaemonClaudeFolder;
}

export function workContextKey(
  context: string | null | undefined,
): string | null {
  return context === undefined || context === 'personal' ? null : context;
}

export function launchWorkOwner(
  executionContext: WorkerAgentTurnLaunch['executionContext'],
): WorkOwner {
  const context = workContextKey(executionContext);
  return context === null
    ? { kind: 'personal' }
    : { kind: 'organization', organizationId: context.slice('org:'.length) };
}

export function claudeTurnPayer(
  source: DaemonClaudeLeaseSource,
  params: Pick<WorkerAgentTurnRunParams, 'turnRunId' | 'model'>,
  launch: Pick<WorkerAgentTurnLaunch, 'routing' | 'executionContext'>,
): ClaudeTurnPayer | null {
  const work = {
    owner: launchWorkOwner(launch.executionContext),
    workContext: workContextKey(launch.executionContext),
  };
  if (isOllamaTurn(params)) {
    const local = source.ollamaTurn?.(params.turnRunId);
    if (!local || launch.routing) return null;
    return {
      route: 'ollama',
      leasedRoute: 'ollama',
      leaseId: local.leaseId,
      sdkModel: local.model,
      routeEnv: local.claudeEnv,
      ...work,
    };
  }
  const claudeFolder = source.claudeFolder?.(params.turnRunId);
  const placed = { ...work, ...(claudeFolder && { claudeFolder }) };
  const route = launch.routing?.route ?? 'native_subscription';
  const routeEnv = source.routeEnv?.(params.turnRunId);
  const lease = source.routeLease?.(params.turnRunId);
  if (route === 'native_subscription') {
    if (launch.routing?.userCredential && (!routeEnv || !lease)) return null;
    return {
      route,
      ...(launch.routing?.userCredential &&
        lease && { leaseId: lease.leaseId }),
      ...(routeEnv && { routeEnv }),
      ...placed,
    };
  }
  if (!routeEnv || !lease) return null;
  return {
    route,
    leasedRoute: route,
    leaseId: lease.leaseId,
    ...(lease.sdkModel !== undefined && { sdkModel: lease.sdkModel }),
    routeEnv,
    ...placed,
  };
}

export function claudeSessionModel(
  source: DaemonClaudeLeaseSource,
  payer: ClaudeTurnPayer,
  model: string | null,
): string | null {
  if (model === null || !payer.leasedRoute || payer.leasedRoute === 'ollama')
    return model;
  return source.nativeModel?.(model) === true ? model : null;
}

export function releaseLeaseAfter(
  hold: DaemonTurnLeaseHold | undefined,
  teardown: Promise<unknown>,
  limitMs: number,
): void {
  if (!hold) return;
  const timer = setTimeout(() => hold.release(), limitMs);
  timer.unref?.();
  const settled = (): void => {
    clearTimeout(timer);
    hold.release();
  };
  void teardown.then(settled, settled);
}
