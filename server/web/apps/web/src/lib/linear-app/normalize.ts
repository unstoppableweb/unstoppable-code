import { isBotTriggerLabel } from '@canopy/protocol/bots';
import { z } from 'zod';
import type { BotTriggerEnvelope } from '@/lib/bot-triggers/outbox';
import { isLinearId } from './config';

const TITLE_MAX = 500;
const TEXT_MAX = 16_000;
const LABELS_MAX = 500;
const MENTION_PATTERN = /(^|[\s(])@[a-z0-9][a-z0-9-]{0,63}\b/i;

const Id = z.string().refine(isLinearId);
const Time = z.iso.datetime({ offset: true });
const Ids = z.array(Id).max(500);

const DeliverySchema = z.object({
  type: z.string(),
  action: z.string(),
  organizationId: Id,
});
const ActorSchema = z.object({ actor: z.object({ id: Id, type: z.string() }) });
const IssueSchema = z.object({
  url: z.string().optional(),
  data: z.object({
    id: Id,
    identifier: z.string().max(64),
    title: z.string(),
    url: z.string().optional(),
    updatedAt: Time,
    delegateId: Id.nullish(),
    labelIds: Ids.optional(),
    labels: z
      .array(z.object({ id: Id, name: z.string() }))
      .max(500)
      .optional(),
  }),
  updatedFrom: z
    .object({ delegateId: Id.nullish(), labelIds: Ids.optional() })
    .optional(),
});
const CommentSchema = z.object({
  url: z.string().optional(),
  data: z.object({
    id: Id,
    body: z.string(),
    userId: Id,
    issueId: Id,
    createdAt: Time,
    issue: z
      .object({ identifier: z.string().max(64).optional(), title: z.string() })
      .optional(),
  }),
});

export type LinearIgnoredReason =
  | 'malformed'
  | 'event_type'
  | 'not_user'
  | 'app_user'
  | 'no_change';

export type LinearDelivery =
  | { readonly kind: 'session' }
  | {
      readonly kind: 'revoked';
      readonly organizationId: string;
      readonly oauthClientId: string;
    }
  | {
      readonly kind: 'issue' | 'comment';
      readonly organizationId: string;
      readonly created: boolean;
    }
  | { readonly kind: 'ignored'; readonly reason: LinearIgnoredReason };

export function classifyLinearDelivery(payload: unknown): LinearDelivery {
  const type = z.object({ type: z.string() }).safeParse(payload);
  if (type.success && type.data.type === 'AgentSessionEvent')
    return { kind: 'session' };
  const delivery = DeliverySchema.safeParse(payload);
  if (!delivery.success) return { kind: 'ignored', reason: 'malformed' };
  const { action, organizationId } = delivery.data;
  switch (delivery.data.type) {
    case 'OAuthApp': {
      if (action !== 'revoked') break;
      const revoked = z.object({ oauthClientId: Id }).safeParse(payload);
      return revoked.success
        ? { kind: 'revoked', organizationId, ...revoked.data }
        : { kind: 'ignored', reason: 'malformed' };
    }
    case 'Issue':
      if (action !== 'create' && action !== 'update') break;
      return { kind: 'issue', organizationId, created: action === 'create' };
    case 'Comment':
      if (action !== 'create') break;
      return { kind: 'comment', organizationId, created: true };
  }
  return { kind: 'ignored', reason: 'event_type' };
}

export interface LinearTriggerEvent {
  readonly kind: 'assigned' | 'labelled' | 'mentioned';
  readonly dedupeKey: string;
  readonly itemKey: string;
  readonly occurredAt: Date;
  readonly envelope: BotTriggerEnvelope;
}

export type LinearNormalized =
  | {
      readonly ok: true;
      readonly identity: string;
      readonly events: readonly LinearTriggerEvent[];
    }
  | { readonly ok: false; readonly reason: LinearIgnoredReason };

function linearUrl(value: string | undefined): string | null {
  try {
    const url = new URL(value ?? '');
    const text = url.toString();
    return url.protocol === 'https:' &&
      url.hostname === 'linear.app' &&
      text.length <= 2048
      ? text
      : null;
  } catch {
    return null;
  }
}

function titleOf(identifier: string | undefined, title: string): string {
  return (identifier ? `${identifier} ${title}` : title).slice(0, TITLE_MAX);
}

function issueEvents(
  payload: unknown,
  created: boolean,
  appUserId: string,
): LinearTriggerEvent[] | null {
  const parsed = IssueSchema.safeParse(payload);
  if (!parsed.success) return null;
  const { url, data, updatedFrom } = parsed.data;
  const event = {
    itemKey: `linear:issue:${data.id}`,
    occurredAt: new Date(data.updatedAt),
    envelope: {
      title: titleOf(data.identifier, data.title),
      url: linearUrl(data.url ?? url),
    },
  };
  const events: LinearTriggerEvent[] = [];
  const names = (labels: readonly { readonly name: string }[]): string[] =>
    labels
      .map((label) => label.name)
      .filter(isBotTriggerLabel)
      .slice(0, LABELS_MAX);
  const delegateChanged =
    created ||
    (updatedFrom?.delegateId !== undefined &&
      updatedFrom.delegateId !== appUserId);
  if (data.delegateId === appUserId && delegateChanged) {
    const labels = names(data.labels ?? []);
    events.push({
      ...event,
      kind: 'assigned',
      dedupeKey: `linear:assigned:${data.id}:${data.updatedAt}`,
      envelope:
        labels.length > 0 ? { ...event.envelope, labels } : event.envelope,
    });
  }
  const before = created ? [] : updatedFrom?.labelIds;
  if (before !== undefined) {
    const added = new Set(data.labelIds?.filter((id) => !before.includes(id)));
    const labels = names(
      (data.labels ?? []).filter((label) => added.has(label.id)),
    );
    if (labels.length > 0)
      events.push({
        ...event,
        kind: 'labelled',
        dedupeKey: `linear:labelled:${data.id}:${data.updatedAt}`,
        envelope: { ...event.envelope, labels },
      });
  }
  return events;
}

export function normalizeLinearEvent(
  payload: unknown,
  delivery: Extract<LinearDelivery, { kind: 'issue' | 'comment' }>,
  appUserId: string,
): LinearNormalized {
  const parsed = ActorSchema.safeParse(payload);
  if (!parsed.success) return { ok: false, reason: 'malformed' };
  const { actor } = parsed.data;
  if (actor.type !== 'user') return { ok: false, reason: 'not_user' };
  if (actor.id === appUserId) return { ok: false, reason: 'app_user' };

  if (delivery.kind === 'issue') {
    const events = issueEvents(payload, delivery.created, appUserId);
    if (events === null) return { ok: false, reason: 'malformed' };
    return events.length === 0
      ? { ok: false, reason: 'no_change' }
      : { ok: true, identity: actor.id, events };
  }
  const comment = CommentSchema.safeParse(payload);
  if (!comment.success) return { ok: false, reason: 'malformed' };
  const { url, data } = comment.data;
  if (data.userId === appUserId) return { ok: false, reason: 'app_user' };
  if (!MENTION_PATTERN.test(data.body))
    return { ok: false, reason: 'no_change' };
  return {
    ok: true,
    identity: data.userId,
    events: [
      {
        kind: 'mentioned',
        dedupeKey: `linear:comment:${data.id}`,
        itemKey: `linear:issue:${data.issueId}`,
        occurredAt: new Date(data.createdAt),
        envelope: {
          title: titleOf(data.issue?.identifier, data.issue?.title ?? ''),
          url: linearUrl(url),
          text: data.body.slice(0, TEXT_MAX),
        },
      },
    ],
  };
}
