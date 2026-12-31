import { isBotProjectId } from '@canopy/protocol/chat-targets';
import type {
  WorkerAgentHarness,
  WorkerAgentTurnRunParams,
} from '@canopy/protocol/canopy-core';
import { namesReadableOwner } from './chat-work-context';

export const DAEMON_ACP_TURN_REFUSED =
  "The background service can't run this message.";

export type DaemonAcpHarness = Extract<WorkerAgentHarness, 'cursor'>;

export type DaemonAcpTurnRefusal =
  | 'harness'
  | 'surface'
  | 'bot'
  | 'owner'
  | 'session'
  | 'attachment'
  | 'billing'
  | 'delegation'
  | 'model';

export function daemonAcpTurnRefusal(
  provider: DaemonAcpHarness,
  { providerId, model, scope, launch }: WorkerAgentTurnRunParams,
  runsBots = false,
): DaemonAcpTurnRefusal | null {
  if (
    !launch ||
    providerId !== provider ||
    launch.executionHarness !== provider
  )
    return 'harness';
  const bot = isBotProjectId(scope.workspaceId);
  if (bot && !runsBots) return 'bot';
  if (launch.surface !== (bot ? 'app_advisor' : 'worktree')) return 'surface';
  if (!namesReadableOwner(launch.executionContext)) return 'owner';
  if (
    launch.session.fork !== null ||
    launch.session.reconstructionSeedId !== null
  )
    return 'session';
  if (launch.prompt.blocks.some(({ type }) => type !== 'text'))
    return 'attachment';
  if (
    launch.billing.routes.length > 0 ||
    launch.billing.requiredAccountProxyConnectionId !== null ||
    (launch.routing && launch.routing.route !== 'native_subscription')
  )
    return 'billing';
  if (launch.delegation !== null) return 'delegation';
  return model === null ? 'model' : null;
}
