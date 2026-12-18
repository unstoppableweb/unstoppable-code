// CAN-9199 I2a: main's ingestProviderEventWithResult as the one host engine.
import type { ChatSteeringCapabilities } from '@canopy/protocol/remote-control/shell';
import { isRecord } from '../../../type-guards';
import type { VisualToolIdentityResolver } from '../../storage/chat-visual-contracts';
import type { ChatTurnFrameIngestOutcome } from '../../host/turn-frames/port';
import type { ChatTurnHandoffCommits } from './chat-turn-handoff-commit';
import type { CanonicalChatState } from './chat-state-reducer';
import type { ChatStateV2Repository } from './chat-state-v2-repository';
import {
  ChatIngestIdentityError,
  chatIngestStorageMoved,
  isChatIngestIdentity,
  type ChatIngestIdentity,
  type ChatStorageIdentityResolver,
} from './chat-ingest-identity';
import {
  eventMutationId,
  isNativeVisualToolResultEvent,
} from './provider-event-helpers';
import {
  reduceProviderEvent,
  type EmptyCompletionDiagnostic,
  type ProviderEventInput,
  type ProviderEventReduction,
  type ProviderEventTurnPort,
} from './provider-event-reducer';
const USER_PROMPT_ACCEPTED = 'canopy_user_prompt_accepted';
const CODEX_EVENTS = ['turn.started', 'turn.completed', 'turn.failed'];
export type UnservedProviderEventKind =
  | 'delegation'
  | 'auto_archive'
  | 'input_delivery'
  | 'staged_prompt'
  | 'explicit_stop'
  | 'command_receipt'
  | 'publish_hook'
  | 'visual_unadmitted'
  | 'identity_mismatch';
export type ProviderEventIngestRefusal =
  | { reason: 'frame_kind_not_served'; kind: UnservedProviderEventKind }
  | { reason: 'chat_start_unsupported' };
export type ProviderEventIngestEngineResult =
  | { readonly outcome: ChatTurnFrameIngestOutcome }
  | ({ readonly outcome: 'refused' } & ProviderEventIngestRefusal);
type Result = ProviderEventIngestEngineResult;
type Visual = { resolveToolKey: VisualToolIdentityResolver };
export type ProviderEventFrame = Omit<
  ProviderEventInput,
  'onCommitQueued' | 'commandResult' | 'beforePublish'
> & { readonly commandResult?: never; readonly beforePublish?: never };
type Frame = ProviderEventFrame;
type HostOnly = 'command_receipt' | 'publish_hook' | undefined;
type PromptLoc = 'missing' | 'last' | 'relocate';
export interface ProviderEventIngestOptions {
  readonly origin: 'host'; // Seam: I2a-2 adds `'peer'` with its key and C5.
  readonly identity: ChatIngestIdentity;
}
export interface ProviderEventIngestStorageDiagnostic {
  readonly kind: 'ingest_rollback_failed';
  readonly outcome: 'identity_mismatch' | 'not-applied';
  readonly error: unknown;
}
type StorageDiag = ProviderEventIngestStorageDiagnostic;
export interface ProviderEventIngestHost {
  readonly storage: ChatStorageIdentityResolver;
  repository(): Pick<
    ChatStateV2Repository,
    'hasMutation' | 'locateMessage' | 'getState'
  >;
  readonly commits: ChatTurnHandoffCommits;
  readonly turns: Omit<ProviderEventTurnPort, 'rootTerminalReduced'>;
  isTerminalChatEventData(data: Record<string, unknown>): boolean;
  capabilities(frame: Frame): Promise<ChatSteeringCapabilities | undefined>;
  visualAdmission(frame: Frame): Visual | undefined;
  settleAbandonedTurns(
    frame: Frame,
    ids: readonly string[],
    identity: ChatIngestIdentity,
  ): void | Promise<void>;
  resolveInputHistory(identity: ChatIngestIdentity): void | Promise<void>;
  readonly observe?: {
    rejected?(frame: Frame, reason: string, ownerUserMessageId?: string): void;
    emptyCompletion?(diagnostic: EmptyCompletionDiagnostic): void;
    effectFailed?(frame: Frame, error: unknown): void;
    storageDiagnostic?(frame: Frame, diagnostic: StorageDiag): void;
  };
}
export interface ProviderEventIngestEngine {
  ingest(frame: Frame, options: ProviderEventIngestOptions): Promise<Result>;
  rootTerminalReduced(identity: ChatIngestIdentity, turnId: string): boolean;
  reset(identity: ChatIngestIdentity): void;
}
interface ChatIngest {
  generation: number;
  chain: Promise<unknown>;
  pending: number;
  readonly fences: Set<string>;
}
class IngestAbort extends Error {
  constructor(readonly kind: 'rejected' | 'retry' | 'locate' | Result) {
    super('provider event ingest aborted');
  }
}
const halt = (result: Result | undefined): void => {
  if (result) throw new IngestAbort(result);
};
function snapshot(frame: ProviderEventInput): [Frame, HostOnly] {
  const { onCommitQueued, commandResult, beforePublish, ...portable } = frame;
  void onCommitQueued;
  Object.freeze(portable); // no host callback can retarget the queued frame
  if (commandResult !== undefined) return [portable, 'command_receipt'];
  return [portable, beforePublish === undefined ? undefined : 'publish_hook'];
}
function nativeVisualProvider(frame: Frame): Frame['providerType'] {
  const p = frame.providerType;
  if (p !== undefined)
    return isNativeVisualToolResultEvent(frame) ? p : undefined;
  const tag = isRecord(frame.data) ? frame.data.provider : undefined;
  const probes: readonly Frame['providerType'][] =
    tag === 'cursor' || tag === 'opencode' ? [tag] : ['claude', 'codex'];
  return probes.find((providerType) =>
    isNativeVisualToolResultEvent({ ...frame, providerType }),
  );
}
const unserved = (kind: UnservedProviderEventKind) =>
  ({ outcome: 'refused', reason: 'frame_kind_not_served', kind }) as const;
function refusedFrame(
  f: Frame,
  d: Record<string, unknown>,
  h: ProviderEventIngestHost,
): Result | undefined {
  if (d.type === 'canopy_delegation') return unserved('delegation');
  if (d.type === 'canopy_input_delivery') return unserved('input_delivery');
  if (h.turns.isSetAutoArchiveRequestedEventData(d))
    return unserved('auto_archive');
  if (f.explicitStop !== undefined) return unserved('explicit_stop');
  if (d.type !== USER_PROMPT_ACCEPTED) return undefined;
  const c = d.canopy_claims_chat_start;
  if (c === true || c === 'defer')
    return { outcome: 'refused', reason: 'chat_start_unsupported' };
  if (d.canopy_staged_user_prompt !== undefined)
    return unserved('staged_prompt');
  return undefined;
}
export function createProviderEventIngestEngine(
  host: ProviderEventIngestHost,
): ProviderEventIngestEngine {
  const chats = new Map<string, ChatIngest>();
  const keyOf = (identity: ChatIngestIdentity): string => {
    if (!isChatIngestIdentity(identity)) throw new ChatIngestIdentityError();
    return identity.key;
  };
  const guard = (frame: Frame, call: () => unknown): void =>
    void Promise.resolve()
      .then(call)
      .catch((error: unknown) => host.observe?.effectFailed?.(frame, error))
      .catch(() => undefined);
  const prune = (chat: string, state: ChatIngest): void => {
    if (state.pending === 0 && state.fences.size === 0) chats.delete(chat);
    for (const [idle, held] of chats)
      if (chats.size <= 4_096) return;
      else if (held.pending === 0) chats.delete(idle);
  };
  async function commit(
    frame: Frame,
    hostOnly: HostOnly,
    state: ChatIngest,
    generation: number,
    identity: ChatIngestIdentity,
  ): Promise<Result> {
    // Seam: I2a-2 adds the peer checks (C5) here and in `voided`.
    const voided = (): Result | undefined =>
      state.generation === generation ? undefined : { outcome: 'not-applied' };
    if (state.generation !== generation) return { outcome: 'not-applied' };
    if (hostOnly) return unserved(hostOnly);
    const { scope, chatId } = identity;
    const turns: ProviderEventTurnPort = {
      ...host.turns,
      rootTerminalReduced: (_scope, turnId) => state.fences.has(turnId),
    };
    const data = isRecord(frame.data) ? frame.data : {};
    const early = refusedFrame(frame, data, host);
    if (early) return early;
    const visual = nativeVisualProvider(frame);
    const visualAdmit = visual
      ? host.visualAdmission({ ...frame, providerType: visual })
      : undefined;
    if (visual && !visualAdmit) return unserved('visual_unadmitted');
    const target = { ...scope, chatId };
    const run = turns.classifyProviderRunEvent(frame.data, target);
    if (run.kind === 'reject' || run.reason === 'run_scope_mismatch') {
      guard(frame, () => host.observe?.rejected?.(frame, run.reason));
      return { outcome: 'not-applied' };
    }
    const anchor =
      run.kind === 'transcript_only' && run.run.item
        ? {
            messageId: `codex-${run.run.item.id}`,
            fallbackMessageId: run.run.executionUserMessageId,
          }
        : undefined;
    const t = data.type;
    const checkpoint =
      host.isTerminalChatEventData(data) || t === USER_PROMPT_ACCEPTED;
    const refreshCaps =
      (t === 'system' && data.subtype === 'init') ||
      (typeof t === 'string' &&
        ['result', 'canopy_user_prompt', USER_PROMPT_ACCEPTED].includes(t)) ||
      (t === 'codex' &&
        isRecord(data.event) &&
        typeof data.event.type === 'string' &&
        CODEX_EVENTS.includes(data.event.type));
    // Read voided() after the resolver (which may reset reentrantly).
    const refused = (): Result | undefined => {
      const moved = chatIngestStorageMoved(host.storage, identity);
      return voided() ?? (moved ? unserved('identity_mismatch') : undefined);
    };
    const recheck = (): void => halt(refused());
    const mutationId = eventMutationId(frame);
    const repo = host.repository();
    const msgsOf = (v: Partial<CanonicalChatState>): { id: string }[] =>
      (
        v.tabsFile?.tabs.find((tab) => tab.id === chatId) ??
        v.archivesFile?.archived.find((a) => a.tab.id === chatId)?.tab
      )?.messages ?? [];
    const locate = async (id: string): Promise<PromptLoc> => {
      const at = await repo.locateMessage(scope, chatId, id);
      if (typeof at === 'object') return at.last ? 'last' : 'relocate';
      if (at !== 'active') return 'missing';
      recheck();
      const m = msgsOf(await repo.getState(scope, { chatIds: [chatId] }));
      return m.slice(0, -1).some((x) => x.id === id) ? 'relocate' : 'last';
    };
    let full = false;
    let verify = false;
    let capabilities: ChatSteeringCapabilities | undefined;
    let reduction: ProviderEventReduction | undefined;
    let applied = false;
    let staged = false;
    const pub: { passed: boolean; refused?: Result } = { passed: false };
    try {
      recheck();
      if (refreshCaps)
        try {
          capabilities = await host.capabilities(frame);
        } finally {
          recheck();
        }
      const pid =
        t === 'canopy_user_prompt' &&
        typeof data.canopy_turn_user_message_id === 'string'
          ? data.canopy_turn_user_message_id
          : undefined;
      if (pid !== undefined) {
        const dup = await repo.hasMutation(scope, mutationId);
        recheck();
        const loc = dup ? 'missing' : await locate(pid);
        full = loc === 'relocate';
        verify = loc === 'last';
        recheck();
      }
      for (;;) {
        staged = false;
        reduction = undefined;
        pub.refused = undefined;
        try {
          ({ applied } = await host.commits.transactWithTurnHandoff(
            scope,
            async (current, _revision, context) => {
              halt(voided());
              staged = true;
              reduction = await reduceProviderEvent(
                current,
                frame,
                mutationId,
                checkpoint,
                refreshCaps,
                capabilities,
                anchor,
                false,
                context,
                turns,
                () => undefined,
              );
              halt(voided());
              if (reduction.canonicalAdmissionRejectionReason !== undefined)
                throw new IngestAbort('rejected');
              const { mutations } = reduction;
              if (!full && pid !== undefined) {
                if (mutations.some((m) => m.type === 'messages.replaced'))
                  throw new IngestAbort('retry');
                const msgs = msgsOf(current);
                const i = msgs.findIndex(({ id }) => id === pid);
                if (i >= 0 ? i < msgs.length - 1 : verify)
                  throw new IngestAbort(i >= 0 ? 'retry' : 'locate');
              }
              return mutations;
            },
            {
              source: frame.source ?? 'provider',
              mutationId,
              checkpoint,
              chatIds: [chatId],
              fullTranscript: full,
              ...(full ? { rewriteReason: 'prompt_relocation' } : {}),
              ...(anchor ? { messageAnchor: anchor } : {}),
              beforePublish: () => {
                pub.refused = refused();
                halt(pub.refused);
                pub.passed = true;
              },
            },
            visualAdmit,
          ));
          break;
        } catch (e) {
          if (
            !(e instanceof IngestAbort) ||
            (e.kind !== 'retry' && e.kind !== 'locate')
          )
            throw e;
          verify = false;
          full =
            e.kind === 'retry' ||
            (pid !== undefined && (await locate(pid)) === 'relocate');
          recheck();
        }
      }
    } catch (error) {
      if (error instanceof IngestAbort) {
        if (typeof error.kind === 'object') return error.kind;
      } else {
        const torn = pub.passed
          ? undefined
          : (voided() ?? pub.refused ?? refused());
        if (!torn) throw error;
        const outcome =
          torn.outcome === 'refused' ? 'identity_mismatch' : 'not-applied';
        if (staged)
          guard(frame, () =>
            host.observe?.storageDiagnostic?.(frame, {
              kind: 'ingest_rollback_failed',
              outcome,
              error,
            }),
          );
        return torn;
      }
    }
    const reduced: ProviderEventReduction | undefined = reduction;
    const late = applied ? undefined : refused();
    if (!reduced || late) return late ?? { outcome: 'not-applied' };
    const reason = reduced.canonicalAdmissionRejectionReason;
    const turnId = reduced.rootTerminalTurnId;
    if (reason === undefined && turnId !== undefined && !voided()) {
      state.fences.add(turnId);
      if (state.fences.size > 256)
        state.fences.delete(state.fences.values().next().value ?? turnId);
    }
    if (!applied) {
      const owner = reduced.canonicalAdmissionOwnerTurnUserMessageId;
      if (reason !== undefined)
        guard(frame, () => host.observe?.rejected?.(frame, reason, owner));
      const activityOnly = reason === undefined && reduced.activityOnly;
      return { outcome: activityOnly ? 'activity-only' : 'not-applied' };
    }
    const diag = reduced.emptyCompletionDiagnostic;
    if (diag) guard(frame, () => host.observe?.emptyCompletion?.(diag));
    if (reduced.shouldResolveInputHistory)
      guard(frame, () => host.resolveInputHistory(identity));
    const abandoned = reduced.abandonedTurns ?? [];
    if (abandoned.length > 0)
      guard(frame, () => host.settleAbandonedTurns(frame, abandoned, identity));
    return { outcome: 'applied' };
  }
  return {
    async ingest(input, { identity }) {
      const [frame, hostOnly] = snapshot(input);
      if (
        !isChatIngestIdentity(identity) ||
        frame.chatId !== identity.chatId ||
        frame.projectId !== identity.scope.projectId ||
        frame.worktreeId !== identity.scope.worktreeId
      )
        return unserved('identity_mismatch');
      const chat = identity.key;
      const state: ChatIngest = chats.get(chat) ?? {
        generation: 0,
        chain: Promise.resolve(),
        pending: 0,
        fences: new Set(),
      };
      chats.set(chat, state);
      const generation = state.generation;
      const result = state.chain.then(() =>
        commit(frame, hostOnly, state, generation, identity),
      );
      state.chain = result.catch(() => undefined);
      state.pending += 1;
      const settle = (): void => {
        state.pending -= 1;
        prune(chat, state);
      };
      void result.then(settle, settle);
      return result;
    },
    rootTerminalReduced: (identity, turnId) =>
      chats.get(keyOf(identity))?.fences.has(turnId) === true,
    reset(identity) {
      const chat = keyOf(identity);
      const state = chats.get(chat);
      if (!state) return;
      state.generation += 1;
      state.fences.clear();
      prune(chat, state);
    },
  };
}
