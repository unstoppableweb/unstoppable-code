import { z } from 'zod';

/**
 * A member's Linear account link (CAN-10227, Bot triggers CAN-9823): who the
 * person is in Linear, proven by Linear sign-in with the `read` scope, tied to
 * this account and one computer paired for agents through a first-party
 * "Linear" connection. Their own Linear changes (assigning to the Unstoppable
 * app, an `@` mention, a label) then start their Bots on that computer. We
 * keep the Linear user and workspace ids only: the person's Linear token is
 * revoked as soon as they are read.
 *
 * An account holds one link per Linear workspace, and a Linear user reaches
 * one account: an identity another account holds is refused, never moved.
 * Connect is a settings write (`account.linear.link.start`) that returns
 * Linear's authorize URL; either host opens it in the browser, and the
 * callback links the Linear user only for the signed-in account that started
 * it. While linking isn't offered, the read still lists the person's links
 * and Disconnect still works; Connect answers not found.
 */

/** The Linear link settings API path, for the web route and both hosts. */
export const ACCOUNT_LINEAR_LINKS_PATH = '/api/v1/settings/linear-links';

/** `account.linear.link.start`: Linear's authorize URL for one computer. */
export const ACCOUNT_LINEAR_LINK_START_PATH = `${ACCOUNT_LINEAR_LINKS_PATH}/start`;

/** Where Linear sends the person back after sign-in. */
export const LINEAR_LINK_CALLBACK_PATH = '/api/v1/linear/link/callback';

/** One link's path; `linkId` is the link's external id. */
export function accountLinearLinkPath(linkId: string): string {
  return `${ACCOUNT_LINEAR_LINKS_PATH}/${encodeURIComponent(linkId)}`;
}

/**
 * Why linking is unavailable for this account. `not_offered`: Bot triggers
 * are off for the account or this deployment has no Linear app; existing
 * links are still listed so they can be disconnected. `client_disabled`:
 * Linear links are switched off for everyone. The rest are the hosted Remote
 * Control admission refusals pairing a computer would hit.
 */
export const LINEAR_LINK_UNAVAILABLE_REASONS = [
  'not_offered',
  'client_disabled',
  'personal_account_required',
  'entitlement_denied',
  'entitlement_unavailable',
  'device_relay_not_configured',
] as const;

export type LinearLinkUnavailableReason =
  (typeof LINEAR_LINK_UNAVAILABLE_REASONS)[number];

/**
 * Why an active link can't start Bots right now. `desktop_unpaired`: the
 * computer is no longer paired for agents. The others mean the connection
 * can't be used; Disconnect and connect again.
 */
export const LINEAR_LINK_ATTENTION_REASONS = [
  'not_enabled',
  'account_inactive',
  'connection_invalid',
  'client_disabled',
  'desktop_unpaired',
] as const;

export type LinearLinkAttentionReason =
  (typeof LINEAR_LINK_ATTENTION_REASONS)[number];

export const linearAccountLinkSchema = z.looseObject({
  linkId: z.string().min(1),
  /** The Linear workspace's name when linked; empty when unknown. */
  workspaceName: z.string(),
  computer: z.looseObject({
    /** The computer's remote id, as connection policies store it. */
    remoteId: z.string().min(1),
    name: z.string(),
  }),
  status: z.enum(['active', 'needs_attention']),
  /** Set only when `status` is `needs_attention`. */
  attentionReason: z.enum(LINEAR_LINK_ATTENTION_REASONS).nullable(),
  /** ISO 8601. */
  linkedAt: z.string().min(1),
});

export type LinearAccountLink = z.infer<typeof linearAccountLinkSchema>;

export const accountLinearLinksSchema = z.looseObject({
  available: z.boolean(),
  /** Set only when `available` is false. */
  unavailableReason: z.enum(LINEAR_LINK_UNAVAILABLE_REASONS).nullable(),
  /** Active links, newest first: at most one per Linear workspace. */
  links: z.array(linearAccountLinkSchema),
});

export type AccountLinearLinks = z.infer<typeof accountLinearLinksSchema>;

/** A computer paired for agents, by its remote id, to connect Linear to. */
export const accountLinearLinkStartInputSchema = z.strictObject({
  remoteId: z.string().min(1).max(64),
});

export type AccountLinearLinkStartInput = z.infer<
  typeof accountLinearLinkStartInputSchema
>;

/**
 * Why Connect didn't start. `computer_not_paired`: the computer isn't the
 * account's, or isn't paired for agents. `too_many_attempts`: too many
 * unfinished connects for this account.
 */
export const LINEAR_LINK_START_REFUSALS = [
  'computer_not_paired',
  'too_many_attempts',
] as const;

/** Linear's authorize URL, single use for 10 minutes, or why there is none. */
export const accountLinearLinkStartResultSchema = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true), authorizeUrl: z.string().url() }),
  z.strictObject({
    ok: z.literal(false),
    reason: z.enum(LINEAR_LINK_START_REFUSALS),
  }),
]);

export type AccountLinearLinkStartResult = z.infer<
  typeof accountLinearLinkStartResultSchema
>;

/** Disconnect: one of the caller's own links. */
export const accountLinearLinkInputSchema = z.strictObject({
  linkId: z.string().uuid(),
});

export type AccountLinearLinkInput = z.infer<
  typeof accountLinearLinkInputSchema
>;

/**
 * Where the callback sends the person: the Connections page with
 * `?linear=<outcome>`. `linked_elsewhere`: another account already holds this
 * Linear user; it must be disconnected there first.
 */
export const LINEAR_LINK_OUTCOMES = [
  'linked',
  'cancelled',
  'failed',
  'expired',
  'unavailable',
  'wrong_account',
  'linked_elsewhere',
] as const;

export type LinearLinkOutcome = (typeof LINEAR_LINK_OUTCOMES)[number];
