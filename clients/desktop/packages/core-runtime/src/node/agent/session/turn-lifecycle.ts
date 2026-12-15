import { randomUUID } from 'node:crypto';
import {
  ChatTurnLifecycleEventSchema,
  type ChatTurnLifecycleEvent,
  type ProducerBase,
} from '@canopy/protocol/canopy-core';
import { SHARED_ARTIFACT_SITE_GUIDANCE } from '@canopy/protocol/shared-artifacts';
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

// --- Provider turn lifecycle ---

let lifecycleSink: TurnLifecycleSink = null;
let lifecycleClock: () => number = Date.now;
let endedLookup: TurnLifecycleEndedLookup = null;
let hostRestartLookup: TurnLifecycleHostRestartLookup = null;

// By chat, not provider: the continuation may start on another harness.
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
    // The first turn after an armed continuation is it, unless it binds to
    // another prompt; that disarms it.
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
    // A session the host restarts itself (to load tools) ends its turn
    // there; no one cancelled it.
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

/**
 * Arms the cause the scope's next turn takes, the one a host continuation
 * starts; `null` disarms. Arming again replaces it.
 */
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

/** False when no host answers: a producer then keeps the native id. */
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

/** Injects the host receipt clock; passing null restores the system clock. */
export function setTurnLifecycleClockForTests(
  clock: (() => number) | null,
): void {
  lifecycleClock = clock ?? Date.now;
}

export function onTurnLifecycleSinkChange(
  listener: (registered: boolean) => void,
): () => void {
  sinkChangeListeners.add(listener);
  // A listener loaded after the sink would otherwise miss its registration.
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

// --- Steering eligibility events ---

type SteeringEligibilityListener = (sessionKey: string) => void;

const steeringListeners = new Set<SteeringEligibilityListener>();

/**
 * A chat session's ability to take steered input may have changed.
 */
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

// --- Chat turn liveness probes ---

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
    // An unreadable runner may still be running the turn.
    try {
      if (probe(projectId, worktreeId, chatId)) return true;
    } catch {
      return true;
    }
  }
  return false;
}

// --- Turn account resolution ---

/**
 * How a chat turn resolves a connector the person holds several accounts of
 * (CAN-6232).
 */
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

/** A session's unattended facts for plugin resolution, when it has them. */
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

/**
 * The part of a session's capability signature that keeps an automation's
 * unattended session and a person's attended one apart.
 */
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

export const ARTIFACT_REPUBLISH_RUN_NOTE = `This turn runs a local automation that keeps one shared artifact updated. To publish new content to it, dispatch the shared_artifact.republish action with a source: a visual you showed in this chat or a file in this workspace. The automation already chose the artifact, so omit artifactId. If nothing changed, it publishes nothing. ${SHARED_ARTIFACT_SITE_GUIDANCE}`;

/** A turn's system prompt append with the republish note when it holds the grant. */
export function withArtifactRepublishRunNote(
  append: string | undefined,
  opts: Pick<AgentSessionOptions, 'artifactRepublishAutomationId'>,
): string | undefined {
  if (opts.artifactRepublishAutomationId === undefined) return append;
  return append
    ? `${append}\n\n${ARTIFACT_REPUBLISH_RUN_NOTE}`
    : ARTIFACT_REPUBLISH_RUN_NOTE;
}

export function artifactRepublishRuntimeFields(
  opts: Pick<AgentSessionOptions, 'artifactRepublishAutomationId'>,
): { automationRun?: { readonly automationId: string } } {
  return opts.artifactRepublishAutomationId
    ? { automationRun: { automationId: opts.artifactRepublishAutomationId } }
    : {};
}

// --- Prompt suggestions ---

export async function readPromptSuggestionsEnabled(): Promise<boolean> {
  try {
    const preferences = await agentSessionHostPort().readPreferencesFile();
    return preferences.promptSuggestionsEnabled !== false;
  } catch {
    return DEFAULT_PREFERENCES.promptSuggestionsEnabled !== false;
  }
}

export async function sendPromptSuggestion(
  interfacePort: AgentSessionInterfacePort,
  target: AgentChatTarget,
  suggestion: unknown,
  turnUserMessageId: string,
): Promise<void> {
  if (typeof suggestion !== 'string') return;
  const text = suggestion.trim();
  if (!text || !(await readPromptSuggestionsEnabled())) return;
  const data: AgentSessionPromptSuggestionEventData = {
    type: 'canopy_prompt_suggestion',
    text,
    turnUserMessageId,
  };
  interfacePort.publishPromptSuggestion(target, data);
}
