import { randomUUID } from 'node:crypto';
import { stringifyAgentWatcherPayload } from '@canopy/agent-actions';
import type { SharedArtifact } from '@canopy/protocol/canopy-core';
import {
  sharedArtifactSharePath,
  type SharedArtifactSource,
} from '@canopy/protocol/shared-artifacts';

import { logMainProcessWarn } from '../lib/main-process-logging';

const HELD_NOTICE_RETRY_MS = 5_000;
const HELD_NOTICE_LIMIT_MS = 24 * 60 * 60_000;

export const AGENT_SHARE_TTL_MS = 60 * 60 * 1000;
export const MAX_PENDING_AGENT_SHARES = 32;

export const AGENT_SHARE_NOTICE_KIND = 'Artifact share';

export interface AgentShareDestination {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export interface AgentShareRequest {
  readonly destination: AgentShareDestination;
  readonly source: SharedArtifactSource;
  readonly title: string;
}

interface PendingAgentShare extends AgentShareRequest {
  readonly expiresAt: number;
}

export interface AgentShareRegistry {
  register(request: AgentShareRequest): string;
  drop(id: string): void;
  peek(id: string): AgentShareRequest | undefined;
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

export function agentShareNoticeMessage(input: {
  readonly id: string;
  readonly request: AgentShareRequest;
  readonly artifact: SharedArtifact | null;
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
  readonly findBySource: (
    source: SharedArtifactSource,
  ) => Promise<SharedArtifact | null>;
  readonly origin: () => Promise<string | null>;
  readonly deliver: (
    message: AgentShareNoticeMessage,
  ) => Promise<AgentShareNoticeDeliveryOutcome>;
  readonly brand: AgentShareBrand;
  readonly wait?: (ms: number) => Promise<void>;
}

export const AGENT_SHARE_READ_RETRY_MS: readonly number[] = [250, 1_000];

function waitFor(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function settleAgentShare(
  id: string,
  dependencies: AgentShareSettleDependencies,
): Promise<boolean> {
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
  const message = agentShareNoticeMessage({
    id,
    request,
    artifact,
    origin,
    brand: dependencies.brand,
  });
  try {
    const outcome = await dependencies.deliver(message);
    return outcome === 'submitted' || outcome === 'already_delivered';
  } catch (error) {
    if (!isHeldDelivery(error)) throw error;
    void deliverOnceTaken(id, request, dependencies, wait);
    return true;
  }
}

function isHeldDelivery(error: unknown): boolean {
  return error instanceof Error && Reflect.get(error, 'outcome') === 'held';
}

async function deliverOnceTaken(
  id: string,
  request: AgentShareRequest,
  {
    origin: readOrigin,
    findBySource,
    deliver,
    brand,
  }: AgentShareSettleDependencies,
  wait: (ms: number) => Promise<void>,
): Promise<void> {
  const until = Date.now() + HELD_NOTICE_LIMIT_MS;
  while (Date.now() < until) {
    await wait(HELD_NOTICE_RETRY_MS);
    const origin = await readOrigin().catch(() => null);
    if (origin === null) return;
    let artifact: SharedArtifact | null;
    try {
      artifact = await findBySource(request.source);
    } catch {
      continue;
    }
    try {
      await deliver(
        agentShareNoticeMessage({ id, request, artifact, origin, brand }),
      );
      return;
    } catch (error) {
      if (isHeldDelivery(error)) continue;
      logMainProcessWarn('An artifact share outcome was not posted.', error);
      return;
    }
  }
  logMainProcessWarn('An artifact share outcome waited too long for its chat.');
}
