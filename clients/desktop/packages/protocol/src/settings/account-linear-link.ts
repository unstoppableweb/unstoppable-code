import { z } from 'zod';
import {
  DEFAULT_BOT_TRIGGER_LABEL_PATTERN,
  isBotTriggerLabel,
} from '../bots/bot-triggers';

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

/**
 * The Linear OAuth app's name, as Linear shows it in a workspace (the
 * assignee, "via …" on its comments). One app per deployment, the same for
 * every brand: never the desktop brand's name.
 */
export const LINEAR_APP_NAME = 'Unstoppable';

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
  /**
   * Whether the workspace has the Unstoppable app installed (CAN-10221).
   * Absent from an older web, which reads as installed.
   */
  appInstalled: z.boolean().optional(),
});

export type LinearAccountLink = z.infer<typeof linearAccountLinkSchema>;

/** A computer paired for agents that Linear can connect to (CAN-10221). */
export const linearLinkComputerSchema = z.looseObject({
  /** The computer's remote id, as connection policies store it. */
  remoteId: z.string().min(1),
  name: z.string(),
  online: z.boolean(),
  /** The computer's relay device id, so a desktop can tell which is itself. */
  deviceId: z.string().min(1).nullable().optional(),
});

export type LinearLinkComputer = z.infer<typeof linearLinkComputerSchema>;

export const accountLinearLinksSchema = z.looseObject({
  available: z.boolean(),
  /** Set only when `available` is false. */
  unavailableReason: z.enum(LINEAR_LINK_UNAVAILABLE_REASONS).nullable(),
  /** Active links, newest first: at most one per Linear workspace. */
  links: z.array(linearAccountLinkSchema),
  /**
   * Computers paired for agents (not pending removal) Connect may use
   * (CAN-10221). Absent from an older web.
   */
  computers: z.array(linearLinkComputerSchema).optional(),
  /**
   * Whether the account has a Connect still open in the browser: an attempt
   * not used yet and not expired (CAN-10457). A Triggers tab waiting for a
   * Connect reads false, with no new link, as the browser step being over.
   * Absent from an older web, or when it couldn't be read.
   */
  connectPending: z.boolean().optional(),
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

/**
 * Bot trigger labels in the person's linked Linear workspaces (CAN-10221).
 * The cloud reads and creates them with the workspace's Unstoppable app,
 * never with the person's own Linear account, and only in workspaces the
 * person has an active link to and the app is installed in.
 */
export const ACCOUNT_LINEAR_LABELS_PATH = `${ACCOUNT_LINEAR_LINKS_PATH}/labels`;

/** The most label names the read returns. */
export const LINEAR_LABELS_MAX = 250;

/**
 * `account.linear.labels.read`: existing label names for Change label, from
 * the first 250 Linear lists per workspace, so a large workspace's list is
 * not complete.
 */
export const accountLinearLabelsSchema = z.looseObject({
  labels: z.array(z.string().refine(isBotTriggerLabel)).max(LINEAR_LABELS_MAX),
});

export type AccountLinearLabels = z.infer<typeof accountLinearLabelsSchema>;

/**
 * `account.linear.labels.ensure`: a Bot's default label, the only kind the
 * app creates, created if missing.
 */
export const accountLinearLabelEnsureInputSchema = z.strictObject({
  name: z.string().regex(DEFAULT_BOT_TRIGGER_LABEL_PATTERN),
});

export type AccountLinearLabelEnsureInput = z.infer<
  typeof accountLinearLabelEnsureInputSchema
>;

/**
 * Why a label wasn't ensured. `not_connected`: no active link to a
 * workspace with the app installed. `refused`: Linear refused the app's
 * create (its permissions there) and no such label exists. `unreachable`:
 * Linear didn't answer. `too_many_requests`: too many calls, or too many
 * labels created, for now.
 */
export const LINEAR_LABEL_ENSURE_REFUSALS = [
  'not_connected',
  'refused',
  'unreachable',
  'too_many_requests',
] as const;

export const accountLinearLabelEnsureResultSchema = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true) }),
  z.strictObject({
    ok: z.literal(false),
    reason: z.enum(LINEAR_LABEL_ENSURE_REFUSALS),
  }),
]);

export type AccountLinearLabelEnsureResult = z.infer<
  typeof accountLinearLabelEnsureResultSchema
>;
