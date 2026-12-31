import { randomUUID } from 'node:crypto';
import {
  ChatTurnLifecycleEventSchema,
  type ChatTurnLifecycleEvent,
  type ProducerBase,
} from '@canopy/protocol/canopy-core';
import { imitatesAutomatedTurnMessage } from '@canopy/protocol/automated-turn-messages';
import { ARTIFACT_REPUBLISH_RUN_NOTE } from '../artifact-republish-note';
import { agentSessionHostPort, hasAgentSessionHostPort } from './host-port';
import { DEFAULT_PREFERENCES } from '../../preferences/domain/defaults';
import type {
  AgentChatTarget,
  AgentSessionInterfacePort,
  AgentSessionOptions,
  AgentSessionPromptSuggestionEventData,
  AutomationTurnFacts,
  BackgroundSetFields,
  SessionStateFields,
  TurnEndedFields,
  TurnLifecycleContinuation,
  TurnLifecycleEndedLookup,
  TurnLifecycleHostRestartLookup,
  TurnLifecycleProducer,
  TurnLifecycleProvider,
  TurnLifecycleScope,
  TurnLifecycleSink,
  TurnStartedFields,
} from './types';

function warnHost(message: string, ...args: unknown[]): void {
  if (hasAgentSessionHostPort()) {
    agentSessionHostPort().logging.warn(message, ...args);
  }
}

let lifecycleSink: TurnLifecycleSink = null;
let lifecycleClock: () => number = Date.now;
let endedLookup: TurnLifecycleEndedLookup = null;
let hostRestartLookup: TurnLifecycleHostRestartLookup = null;

const continuations = new Map<
  string,
  TurnLifecycleContinuation & { turnId?: string }
>();

function chatKey(scope: TurnLifecycleScope): string {
  return JSON.stringify([scope.projectId, scope.worktreeId, scope.chatId]);
}

const producers = new Map<string, TurnLifecycleProducer>();
const sequences = new Map<string, number>();
const sinkChangeListeners = new Set<(registered: boolean) => void>();

function scopeKey(
  provider: TurnLifecycleProvider,
  scope: TurnLifecycleScope,
): string {
  return JSON.stringify([
    provider,
    scope.projectId,
    scope.worktreeId,
    scope.chatId,
  ]);
}

function nextBase(
  provider: TurnLifecycleProvider,
  scope: TurnLifecycleScope,
  key: string,
): ProducerBase {
  const sequence = (sequences.get(key) ?? 0) + 1;
  sequences.set(key, sequence);
  return {
    version: 1,
    provider,
    ...scope,
    sequence,
    eventId: randomUUID(),
    observedAtMs: lifecycleClock(),
  };
}

class InProcessTurnLifecycleProducer implements TurnLifecycleProducer {
  private warnedInvalidEvent = false;

  constructor(
    private readonly provider: TurnLifecycleProvider,
    private readonly scope: TurnLifecycleScope,
    private readonly key: string,
  ) {}

  turnStarted(fields: TurnStartedFields): void {
    const key = chatKey(this.scope);
    const armed = continuations.get(key);
    let spawnedBy = fields.spawnedBy;
    if (armed && (armed.turnId ?? fields.turnId) === fields.turnId) {
      if (
        fields.userMessageIds.length === 0 ||
        fields.userMessageIds.includes(armed.userMessageId)
      ) {
        armed.turnId = fields.turnId;
        spawnedBy = { ...fields.spawnedBy, ...armed.spawnedBy };
      } else {
        continuations.delete(key);
      }
    }
    this.publish({
      ...fields,
      ...(spawnedBy === undefined ? {} : { spawnedBy }),
      ...nextBase(this.provider, this.scope, this.key),
      type: 'TurnStarted',
    });
  }

  turnEnded(fields: TurnEndedFields): void {
    const key = chatKey(this.scope);
    if (continuations.get(key)?.turnId === fields.turnId)
      continuations.delete(key);
    let restarted = false;
    if (fields.outcome === 'cancelled') {
      try {
        restarted = hostRestartLookup?.(this.scope) === true;
      } catch {
        restarted = false;
      }
    }
    this.publish({
      ...fields,
      ...(restarted ? { outcome: 'completed' as const } : {}),
      ...nextBase(this.provider, this.scope, this.key),
      type: 'TurnEnded',
    });
  }

  sessionState(fields: SessionStateFields): void {
    this.publish({
      ...fields,
      ...nextBase(this.provider, this.scope, this.key),
      type: 'SessionState',
    });
  }

  backgroundSet(fields: BackgroundSetFields): void {
    this.publish({
      ...fields,
      ...nextBase(this.provider, this.scope, this.key),
      type: 'BackgroundSet',
    });
  }

  private publish(event: ChatTurnLifecycleEvent): void {
    const validated = ChatTurnLifecycleEventSchema.safeParse(event);
    if (!validated.success) {
      if (!this.warnedInvalidEvent) {
        this.warnedInvalidEvent = true;
        warnHost(
          '[ClaudeTurnLifecycle] Invalid provider-neutral lifecycle event was dropped.',
          validated.error,
        );
      }
      return;
    }

    const sink = lifecycleSink;
    if (!sink) return;

    try {
      sink(validated.data);
    } catch (error) {
      warnHost(
        '[ClaudeTurnLifecycle] Lifecycle sink failed; event was dropped.',
        error,
      );
    }
  }
}

function notifySinkChange(registered: boolean): void {
  sinkChangeListeners.forEach((listener) => {
    try {
      listener(registered);
    } catch (error) {
      warnHost('[ProviderTurnLifecycle] Sink-change listener failed.', error);
    }
  });
}

export function setTurnLifecycleSink(sink: TurnLifecycleSink): void {
  const wasRegistered = lifecycleSink !== null;
  lifecycleSink = sink;
  const isRegistered = lifecycleSink !== null;
  if (wasRegistered !== isRegistered) notifySinkChange(isRegistered);
}

export function setTurnLifecycleEndedLookup(
  lookup: TurnLifecycleEndedLookup,
): void {
  endedLookup = lookup;
}

export function setTurnLifecycleHostRestartLookup(
  lookup: TurnLifecycleHostRestartLookup,
): void {
  hostRestartLookup = lookup;
}

export function armTurnLifecycleContinuation(
  scope: TurnLifecycleScope,
  continuation: TurnLifecycleContinuation | null,
): void {
  if (continuation === null) continuations.delete(chatKey(scope));
  else
    continuations.set(chatKey(scope), {
      userMessageId: continuation.userMessageId,
      spawnedBy: { ...continuation.spawnedBy },
    });
}

export function hasTurnLifecycleEnded(
  scope: TurnLifecycleScope,
  turnId: string,
): boolean {
  try {
    return endedLookup?.(scope, turnId) === true;
  } catch {
    return false;
  }
}

export function setTurnLifecycleClockForTests(
  clock: (() => number) | null,
): void {
  lifecycleClock = clock ?? Date.now;
}

export function onTurnLifecycleSinkChange(
  listener: (registered: boolean) => void,
): () => void {
  sinkChangeListeners.add(listener);
  if (lifecycleSink !== null) {
    try {
      listener(true);
    } catch (error) {
      warnHost('[ProviderTurnLifecycle] Sink-change listener failed.', error);
    }
  }
  return () => sinkChangeListeners.delete(listener);
}

export function getTurnLifecycleProducer(
  provider: TurnLifecycleProvider,
  scope: TurnLifecycleScope,
): TurnLifecycleProducer {
  const key = scopeKey(provider, scope);
  const existing = producers.get(key);
  if (existing) return existing;

  const producer = new InProcessTurnLifecycleProducer(
    provider,
    { ...scope },
    key,
  );
  producers.set(key, producer);
  return producer;
}

export function releaseTurnLifecycleProducer(
  provider: TurnLifecycleProvider,
  scope: TurnLifecycleScope,
): void {
  producers.delete(scopeKey(provider, scope));
}

type SteeringEligibilityListener = (sessionKey: string) => void;

const steeringListeners = new Set<SteeringEligibilityListener>();

export function notifySteeringEligibilityChanged(sessionKey: string): void {
  for (const listener of Array.from(steeringListeners)) {
    try {
      listener(sessionKey);
    } catch (error) {
      warnHost(
        '[steering-eligibility] A listener failed for a chat session:',
        error,
      );
    }
  }
}

export function subscribeSteeringEligibility(
  listener: SteeringEligibilityListener,
): () => void {
  steeringListeners.add(listener);
  return (): void => {
    steeringListeners.delete(listener);
  };
}

type ChatTurnLivenessProbe = (
  projectId: string,
  worktreeId: string,
  chatId: string,
) => boolean;

const livenessProbes = new Set<ChatTurnLivenessProbe>();

export function registerChatTurnLivenessProbe(
  probe: ChatTurnLivenessProbe,
): () => void {
  livenessProbes.add(probe);
  return () => {
    livenessProbes.delete(probe);
  };
}

export function anyChatTurnLivenessProbe(
  projectId: string,
  worktreeId: string,
  chatId: string,
): boolean {
  for (const probe of livenessProbes) {
    try {
      if (probe(projectId, worktreeId, chatId)) return true;
    } catch {
      return true;
    }
  }
  return false;
}

export function turnAccountResolution(
  turn: AutomationTurnFacts,
): Pick<
  AgentSessionOptions,
  | 'accountResolution'
  | 'sharedConnectionWrites'
  | 'artifactRepublishAutomationId'
> {
  if (
    turn.automationDispatch === undefined &&
    turn.automationName === undefined
  )
    return {};
  const writes = turn.automationDispatch?.sharedConnectionWrites;
  const republish = turn.automationDispatch?.artifactRepublishAutomationId;
  return {
    accountResolution: 'unattended',
    ...(writes === undefined ? {} : { sharedConnectionWrites: writes }),
    ...(republish === undefined
      ? {}
      : { artifactRepublishAutomationId: republish }),
  };
}

export function unattendedPluginOptions(
  opts: Pick<
    AgentSessionOptions,
    'accountResolution' | 'sharedConnectionWrites'
  >,
): {
  accountResolution?: 'unattended';
  sharedConnectionWrites?: Readonly<Record<string, readonly string[]>>;
} {
  if (opts.accountResolution !== 'unattended') return {};
  return {
    accountResolution: 'unattended',
    ...(opts.sharedConnectionWrites === undefined
      ? {}
      : { sharedConnectionWrites: opts.sharedConnectionWrites }),
  };
}

export function accountResolutionSignature(
  opts: Pick<
    AgentSessionOptions,
    | 'accountResolution'
    | 'sharedConnectionWrites'
    | 'artifactRepublishAutomationId'
  >,
): string {
  if (opts.accountResolution !== 'unattended') return '';
  const republish =
    opts.artifactRepublishAutomationId === undefined
      ? ''
      : `@republish:${JSON.stringify(opts.artifactRepublishAutomationId)}`;
  const writes = opts.sharedConnectionWrites;
  if (writes === undefined) return `@unattended${republish}`;
  const canonical = Object.keys(writes)
    .sort()
    .map((id) => [id, [...(writes[id] ?? [])].sort()]);
  return `@unattended:${JSON.stringify(canonical)}${republish}`;
}

export function withArtifactRepublishRunNote(
  append: string | undefined,
  opts: Pick<
    AgentSessionOptions,
    | 'artifactRepublishAutomationId'
    | 'managedDelegationMode'
    | 'providerType'
    | 'managedDelegationSurface'
  >,
): string | undefined {
  const notes = [
    opts.artifactRepublishAutomationId === undefined
      ? undefined
      : ARTIFACT_REPUBLISH_RUN_NOTE,
    hasAgentSessionHostPort()
      ? agentSessionHostPort().managedDelegationNote?.(
          opts.managedDelegationMode,
          opts,
        )
      : undefined,
  ].filter((note) => note !== undefined);
  if (notes.length === 0) return append;
  return [append, ...notes].filter(Boolean).join('\n\n');
}

export function artifactRepublishRuntimeFields(
  opts: Pick<AgentSessionOptions, 'artifactRepublishAutomationId'>,
): { automationRun?: { readonly automationId: string } } {
  return opts.artifactRepublishAutomationId
    ? { automationRun: { automationId: opts.artifactRepublishAutomationId } }
    : {};
}

export async function readPromptSuggestionsEnabled(): Promise<boolean> {
  try {
    const preferences = await agentSessionHostPort().readPreferencesFile();
    return preferences.promptSuggestionsEnabled !== false;
  } catch {
    return DEFAULT_PREFERENCES.promptSuggestionsEnabled !== false;
  }
}

export async function readPromptSuggestionsEnabledForAdvertising(): Promise<boolean> {
  try {
    const read = await agentSessionHostPort().readPreferencesFileDetailed();
    return (
      read.authority !== 'unreadable' &&
      read.preferences.promptSuggestionsEnabled !== false
    );
  } catch {
    return false;
  }
}

const UNPRINTABLE = /[^\P{Cc}\t\n]/u;

export function offerablePromptSuggestion(suggestion: unknown): string | null {
  if (typeof suggestion !== 'string') return null;
  const text = suggestion.trim();
  if (
    !/[\p{L}\p{N}]/u.test(text) ||
    UNPRINTABLE.test(text) ||
    imitatesAutomatedTurnMessage(text)
  )
    return null;
  return text;
}

export async function sendPromptSuggestion(
  interfacePort: AgentSessionInterfacePort,
  target: AgentChatTarget,
  suggestion: unknown,
  turnUserMessageId: string,
  isCurrent?: () => boolean,
): Promise<void> {
  const text = offerablePromptSuggestion(suggestion);
  if (text === null || !(await readPromptSuggestionsEnabled())) return;
  if (isCurrent && !isCurrent()) return;
  const data: AgentSessionPromptSuggestionEventData = {
    type: 'canopy_prompt_suggestion',
    text,
    turnUserMessageId,
  };
  await interfacePort.publishPromptSuggestion(target, data, isCurrent);
}
