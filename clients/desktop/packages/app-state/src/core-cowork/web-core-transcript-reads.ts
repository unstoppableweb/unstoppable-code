import type {
  DelegationPage,
  TranscriptReadClient,
  TranscriptReadResult,
  TranscriptReadSource,
} from '@canopy/app-core';
import { parseCoreChatChildPage } from '@canopy/protocol/canopy-core';
import type { CoreCoworkInvoker } from './invoker';

export interface WebCoreTranscriptScope {
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

const UNAVAILABLE = { ok: false, kind: 'unavailable' } as const;

function aborted(signal: AbortSignal): Promise<{ readonly aborted: true }> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve({ aborted: true });
    signal.addEventListener('abort', () => resolve({ aborted: true }), {
      once: true,
    });
  });
}

export function createWebCoreTranscriptReadClient(deps: {
  readonly invoker: () => CoreCoworkInvoker | null;
  readonly scopeFor: (
    source: TranscriptReadSource,
  ) => WebCoreTranscriptScope | null;
}): TranscriptReadClient {
  return {
    delegationPage: async (
      request,
      signal,
    ): Promise<TranscriptReadResult<DelegationPage>> => {
      const invoker = deps.invoker();
      const scope = deps.scopeFor(request);
      if (
        invoker === null ||
        scope === null ||
        request.archivedContainerId !== undefined ||
        request.standaloneHistory !== undefined
      )
        return UNAVAILABLE;
      const reply = await Promise.race([
        invoker
          .request('core.chat.transcript.page', {
            scope,
            target: {
              kind: 'delegation',
              chatId: scope.chatId,
              delegationId: request.target.delegationId,
              runGeneration: request.target.runGeneration,
            },
            ...(request.cursor === undefined ? {} : { cursor: request.cursor }),
          })
          .catch(() => null),
        aborted(signal),
      ]);
      if (reply === null) return { ok: false, kind: 'failed' };
      if ('aborted' in reply) return { ok: false, kind: 'cancelled' };
      if (!reply.ok)
        return {
          ok: false,
          kind:
            reply.error.kind === 'capability_unavailable' ||
            reply.error.kind === 'not_found'
              ? 'unavailable'
              : 'failed',
          ...(reply.error.retry.kind === 'never'
            ? { reason: reply.error.message }
            : {}),
        };
      const page = parseCoreChatChildPage(reply.value);
      return page === undefined
        ? { ok: false, kind: 'failed' }
        : { ok: true, value: page };
    },
    content: () => Promise.resolve(UNAVAILABLE),
    blocks: () => Promise.resolve(UNAVAILABLE),
  };
}
