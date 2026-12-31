import { z } from 'zod';
import type { FeedItem } from '../feed';
import { settingsRouteIdSchema } from './routes';

export function settingsOrganizationFeedStreamPath(
  organizationId: string,
  teamId?: string,
): string {
  const path = `/api/account/organizations/${encodeURIComponent(organizationId)}/stream`;
  return teamId === undefined
    ? path
    : `${path}?teamId=${encodeURIComponent(teamId)}`;
}

export function settingsCreditPoolStreamPath(organizationId?: string): string {
  return organizationId === undefined
    ? '/api/account/billing/credits/stream'
    : settingsOrganizationFeedStreamPath(organizationId);
}

export const settingsOrganizationFeedScopeSchema = z.strictObject({
  kind: z.literal('organization-feed'),
  organizationId: settingsRouteIdSchema,
  teamId: settingsRouteIdSchema.optional(),
  lastSequence: z.number().int().nonnegative().optional(),
});

export const settingsCreditPoolScopeSchema = z.strictObject({
  kind: z.literal('credit-pool'),
  organizationId: settingsRouteIdSchema.optional(),
});

export const settingsSubscriptionScopeSchema = z.discriminatedUnion('kind', [
  settingsOrganizationFeedScopeSchema,
  settingsCreditPoolScopeSchema,
]);

export type SettingsOrganizationFeedScope = z.infer<
  typeof settingsOrganizationFeedScopeSchema
>;
export type SettingsCreditPoolScope = z.infer<
  typeof settingsCreditPoolScopeSchema
>;
export type SettingsSubscriptionScope = z.infer<
  typeof settingsSubscriptionScopeSchema
>;

export const SETTINGS_SUBSCRIPTION_STATES = [
  'connecting',
  'open',
  'reconnecting',
  'disabled',
] as const;

export type SettingsSubscriptionState =
  (typeof SETTINGS_SUBSCRIPTION_STATES)[number];

export const settingsFeedEnvelopeSchema = z.looseObject({
  type: z.literal('feed.item'),
  eventId: z.string().min(1),
  occurredAt: z.string(),
  sequence: z.number(),
  payload: z.looseObject({ id: z.string(), type: z.string() }),
});

export const settingsCreditPoolEnvelopeSchema = z.looseObject({
  type: z.literal('credit.pool'),
  eventId: z.string().min(1),
  occurredAt: z.string(),
  sequence: z.number(),
  payload: z.looseObject({ balanceCredits: z.number() }),
});

export type SettingsEvent =
  | {
      type: 'feed.item';
      organizationId: string;
      sequence: number;
      eventId: string;
      item: FeedItem;
    }
  | { type: 'credit.pool'; organizationId?: string }
  | { type: 'reconnected'; organizationId?: string }
  | {
      type: 'state';
      organizationId?: string;
      state: SettingsSubscriptionState;
      error?: 'expired' | 'forbidden' | 'unsupported_server';
    };
