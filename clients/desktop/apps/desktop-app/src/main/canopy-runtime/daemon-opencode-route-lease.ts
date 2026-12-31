import { buildChatSessionKey } from '@canopy/core-runtime/node/agent/session';
import {
  resolveGatewayModelEntry,
  resolveOwnerGatewayModelId,
} from '@canopy/execution-engine/lib/gateway-model-availability';
import type {
  WorkerAgentOpenCodeRouteLease,
  WorkerAgentTurnCredentialBinding,
} from '@canopy/protocol/canopy-core';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import type { resolveAiCreditsAttribution as resolveAttributionType } from '../agents/ai-credits-routing';
import type { openOpenCodeInferenceLease as openLeaseType } from '../opencode/inference-host';

const OUTPUT_LIMIT_MAX = 16_384;

export interface OpenCodeTurnRouteLease extends WorkerAgentOpenCodeRouteLease {
  release(): void;
}

export async function leaseOpenCodeTurnRoute(
  { scope }: Pick<WorkerAgentTurnCredentialBinding, 'scope'>,
  model: string,
  workOwner: WorkOwner,
  signal: AbortSignal,
  deps: {
    readonly openLease?: typeof openLeaseType;
    readonly attribution?: typeof resolveAttributionType;
  } = {},
): Promise<OpenCodeTurnRouteLease> {
  const entry = resolveGatewayModelEntry(
    resolveOwnerGatewayModelId(model, workOwner),
  );
  if (!entry)
    throw new Error(
      'This model is unavailable with OpenCode. Choose another model.',
    );
  const [openLease, attribution] = await Promise.all([
    deps.openLease ??
      import('../opencode/inference-host').then(
        ({ openOpenCodeInferenceLease }) => openOpenCodeInferenceLease,
      ),
    deps.attribution ??
      import('../agents/ai-credits-routing').then(
        ({ resolveAiCreditsAttribution }) => resolveAiCreditsAttribution,
      ),
  ]);
  const names = await attribution(scope.workspaceId, scope.worktreeId);
  const held = new AbortController();
  const cancel = (): void => held.abort(signal.reason);
  if (signal.aborted) cancel();
  else signal.addEventListener('abort', cancel, { once: true });
  try {
    const lease = await openLease({
      model,
      sessionId: buildChatSessionKey(
        scope.workspaceId,
        scope.worktreeId,
        scope.chatId,
      ),
      attribution: { ...names, workOwner },
      signal: held.signal,
      outputLimit: Math.min(OUTPUT_LIMIT_MAX, entry.contextWindow),
    });
    const { selection, headers = {} } = lease?.route ?? {};
    if (!lease || !selection) {
      lease?.dispose();
      throw new Error('This model has no route to lease.');
    }
    if (signal.aborted) {
      lease.dispose();
      throw new Error('The turn credential request was cancelled.');
    }
    return {
      funding: lease.funding,
      route: { ...lease.route, selection, headers: { ...headers } },
      release: () => lease.dispose(),
    };
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}
