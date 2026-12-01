import { randomUUID } from 'node:crypto';
import { stringifyAgentWatcherPayload } from '@canopy/agent-actions';
import type { SharedArtifact } from '@canopy/protocol/canopy-core';
import {
  sharedArtifactSharePath,
  type SharedArtifactSource,
} from '@canopy/protocol/shared-artifacts';

/**
 * Agent shares (CAN-8230, docs/shared-artifacts.md "Agent shares"). When an
 * agent opens the share dialog with `sharing.open_dialog`, main remembers
 * which chat asked, which source it named and the title the dialog opened
 * with. Once the person changed the share and closed the panel, the window
 * reports the id; main then reads the artifact itself (never the window's
 * word for it), builds the link from the account's cloud origin and posts
 * the outcome into the asking chat through the generated watcher message
 * route. The read comes first, retried a few times, and the id is spent only
 * once it answered (CAN-8241); the message is keyed by the id, so a share
 * never posts twice.
 *
 * Entries live in memory only: a restart closes the dialog they wait on.
 */

/** How long an agent share waits for the person. */
export const AGENT_SHARE_TTL_MS = 60 * 60 * 1000;
/** The most agent shares one session waits on; the oldest goes first. */
export const MAX_PENDING_AGENT_SHARES = 32;

/** The watcher title the chat shows above the message. */
export const AGENT_SHARE_NOTICE_KIND = 'Artifact share';

export interface AgentShareDestination {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export interface AgentShareRequest {
  readonly destination: AgentShareDestination;
  readonly source: SharedArtifactSource;
  /** The title the dialog opened with, for a share that was stopped. */
  readonly title: string;
}

interface PendingAgentShare extends AgentShareRequest {
  readonly expiresAt: number;
}

export interface AgentShareRegistry {
  /** Remembers an agent's share request; returns the id the window reports. */
  register(request: AgentShareRequest): string;
  /** Forgets a request whose dialog never opened. */
  drop(id: string): void;
  /** The request for `id`, kept, or undefined when unknown or expired. */
  peek(id: string): AgentShareRequest | undefined;
  /** The request for `id`, removed, or undefined when unknown or expired. */
  take(id: string): AgentShareRequest | undefined;
}

export function createAgentShareRegistry(
  dependencies: {
    readonly now?: () => number;
    readonly newId?: () => string;
  } = {},
): AgentShareRegistry {
  const now = dependencies.now ?? Date.now;
  const newId = dependencies.newId ?? randomUUID;
  // Insertion order is age order, so the first entry is the oldest.
  const pending = new Map<string, PendingAgentShare>();
  const prune = (): void => {
    const at = now();
    for (const [id, entry] of Array.from(pending.entries()))
      if (entry.expiresAt <= at) pending.delete(id);
  };
  const peek = (id: string): AgentShareRequest | undefined => {
    prune();
    const entry = pending.get(id);
    if (entry === undefined) return undefined;
    return {
      destination: entry.destination,
      source: entry.source,
      title: entry.title,
    };
  };
  return {
    register(request): string {
      prune();
      while (pending.size >= MAX_PENDING_AGENT_SHARES) {
        const oldest = pending.keys().next().value;
        if (oldest === undefined) break;
        pending.delete(oldest);
      }
      const id = newId();
      pending.set(id, { ...request, expiresAt: now() + AGENT_SHARE_TTL_MS });
      return id;
    },
    drop(id): void {
      pending.delete(id);
    },
    peek,
    take(id): AgentShareRequest | undefined {
      const request = peek(id);
      if (request !== undefined) pending.delete(id);
      return request;
    },
  };
}

let registry: AgentShareRegistry | null = null;

/** This session's registry. */
export function getAgentShareRegistry(): AgentShareRegistry {
  return (registry ??= createAgentShareRegistry());
}

export interface AgentShareNoticeMessage {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly userMessageId: string;
  readonly text: string;
  readonly hiddenContextText: string;
  readonly watcherFired: { readonly kind: string };
}

type Outcome =
  | {
      readonly kind: 'shared';
      readonly audience: 'team' | 'organization' | 'public';
      readonly audienceName: string | null;
      readonly link: string;
    }
  | { readonly kind: 'not_shared' }
  | { readonly kind: 'stopped' };

/**
 * What the artifact's state says, by the panel's General access rule
 * (`sharedArtifactAccess`): the public link when it is on and allowed, else
 * its team or organization owner, else not shared. No artifact means
 * sharing stopped. A link is given only to a shared artifact.
 */
function outcomeOf(artifact: SharedArtifact | null, origin: string): Outcome {
  if (artifact === null) return { kind: 'stopped' };
  const link = new URL(sharedArtifactSharePath(artifact.id), origin).href;
  if (artifact.public.enabled && artifact.publicSharingAllowed)
    return { kind: 'shared', audience: 'public', audienceName: null, link };
  const { owner } = artifact;
  if (artifact.shareScope === 'team' && owner.type === 'team')
    return {
      kind: 'shared',
      audience: 'team',
      audienceName: owner.name ?? null,
      link,
    };
  if (artifact.shareScope === 'organization' && owner.type === 'organization')
    return {
      kind: 'shared',
      audience: 'organization',
      audienceName: owner.name ?? null,
      link,
    };
  return { kind: 'not_shared' };
}

function visibleText(title: string, outcome: Outcome): string {
  switch (outcome.kind) {
    case 'stopped':
      return `Stopped sharing “${title}”`;
    case 'not_shared':
      return `“${title}” isn’t shared yet`;
    case 'shared': {
      const audience =
        outcome.audience === 'public'
          ? 'anyone with the link'
          : outcome.audience === 'team'
            ? (outcome.audienceName ?? 'your team')
            : outcome.audienceName === null
              ? 'everyone in your organization'
              : `everyone at ${outcome.audienceName}`;
      return `Shared “${title}” with ${audience}: ${outcome.link}`;
    }
  }
}

export interface AgentShareBrand {
  readonly displayName: string;
  readonly toolNamespace: string;
}

/** The message one settled agent share posts; pure, for its golden. */
export function agentShareNoticeMessage(input: {
  readonly id: string;
  readonly request: AgentShareRequest;
  /** The source's artifact as main read it, or null once sharing stopped. */
  readonly artifact: SharedArtifact | null;
  /** The cloud origin share links are built on. */
  readonly origin: string;
  readonly brand: AgentShareBrand;
}): AgentShareNoticeMessage {
  const outcome = outcomeOf(input.artifact, input.origin);
  const title = input.artifact?.title ?? input.request.title;
  const payload = {
    kind: 'artifact_share_settled',
    outcome: outcome.kind,
    ...(outcome.kind === 'shared'
      ? { audience: outcome.audience, link: outcome.link }
      : {}),
  };
  const appName = input.brand.displayName;
  const tag = `${input.brand.toolNamespace}_watcher_event`;
  const hiddenContextText = [
    '<system_instruction>',
    `${appName} artifact share notice. This message was generated by ${appName} when the person finished the share dialog this chat opened with sharing.open_dialog, not typed by the user.`,
    'shared: the person already has the link; acknowledge it in one short sentence and say who can open it. not_shared: nothing is published yet; offer to open the dialog again only if they want to share. stopped: the link no longer works; do not share it again unless asked.',
    'Do not show the raw payload unless the user explicitly asks for debugging details.',
    '',
    `<${tag}>`,
    stringifyAgentWatcherPayload(payload),
    `</${tag}>`,
    '</system_instruction>',
  ].join('\n');
  return {
    projectId: input.request.destination.projectId,
    worktreeId: input.request.destination.worktreeId,
    chatId: input.request.destination.chatId,
    userMessageId: `agent-share-${input.id}`,
    text: visibleText(title, outcome),
    hiddenContextText,
    watcherFired: { kind: AGENT_SHARE_NOTICE_KIND },
  };
}

export type AgentShareNoticeDeliveryOutcome =
  | 'submitted'
  | 'already_delivered'
  | 'terminal_presenter'
  | 'parent_gone';

export interface AgentShareSettleDependencies {
  readonly registry: AgentShareRegistry;
  /** The source's artifact now, as the source index and the server say. */
  readonly findBySource: (
    source: SharedArtifactSource,
  ) => Promise<SharedArtifact | null>;
  /** The signed-in account's share link origin, or null. */
  readonly origin: () => Promise<string | null>;
  readonly deliver: (
    message: AgentShareNoticeMessage,
  ) => Promise<AgentShareNoticeDeliveryOutcome>;
  readonly brand: AgentShareBrand;
  /** Waits between read attempts; tests pass an immediate one. */
  readonly wait?: (ms: number) => Promise<void>;
}

/** The pauses before each retry of a failed read: three reads in all. */
export const AGENT_SHARE_READ_RETRY_MS: readonly number[] = [250, 1_000];

function waitFor(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Posts the outcome of the agent share `id` into the chat that asked for it,
 * once. `origin` runs first and rejects while the shared artifact gate is
 * closed, leaving the id unspent. Resolves false when there is nothing to
 * post: an unknown, spent or expired id, or no share link origin.
 *
 * The source's artifact is read before the id is spent (CAN-8241), and a
 * failed read is retried after each pause in `AGENT_SHARE_READ_RETRY_MS`.
 * When every read fails it rejects and the id stays unspent until it
 * expires: the chat is never told something main couldn't confirm. Of two
 * reports racing on one id, only the one that spends it posts.
 */
export async function settleAgentShare(
  id: string,
  dependencies: AgentShareSettleDependencies,
): Promise<boolean> {
  // The account gate first, so a closed gate never spends the id.
  const origin = await dependencies.origin();
  const pending = dependencies.registry.peek(id);
  if (pending === undefined || origin === null) return false;
  const wait = dependencies.wait ?? waitFor;
  let artifact: SharedArtifact | null;
  for (let attempt = 0; ; attempt += 1) {
    try {
      artifact = await dependencies.findBySource(pending.source);
      break;
    } catch (error) {
      const pause = AGENT_SHARE_READ_RETRY_MS[attempt];
      if (pause === undefined) throw error;
      await wait(pause);
    }
  }
  const request = dependencies.registry.take(id);
  if (request === undefined) return false;
  const outcome = await dependencies.deliver(
    agentShareNoticeMessage({
      id,
      request,
      artifact,
      origin,
      brand: dependencies.brand,
    }),
  );
  return outcome === 'submitted' || outcome === 'already_delivered';
}
