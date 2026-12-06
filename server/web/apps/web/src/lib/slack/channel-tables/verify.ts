// ---------------------------------------------------------------------------
// Compares Slack's rows on its own tables with their copies on the channel
// tables (CAN-9008), for the operator to run before flipping
// `canopy-web-slack-channel-tables` in an environment (see
// `scripts/slack-channel-tables.md`).
//
// Each comparison is one statement, so it reads one snapshot: with the
// dual-write in place, a row and its copy are written in one transaction, so
// any difference it reports is real, not a write in flight. It projects both
// sides onto the channel columns (Slack's keys encoded as `keys.ts` does,
// link ids compared by the link's `external_id`, a tracked row's expiry
// update by its kind) and reports, per table: the row counts, the rows
// missing on either side, the rows that differ, and a sample of them by
// their numeric ids and the names of the columns that differ. It never
// reads message text or prints a Slack id.
// ---------------------------------------------------------------------------

import { Prisma } from '../../../../generated/client';

export const SLACK_CHANNEL_TABLES = [
  'events',
  'dispatches',
  'updates',
  'links',
  'notices',
  'attempts',
] as const;

export type SlackChannelTable = (typeof SLACK_CHANNEL_TABLES)[number];

/** What a comparison reads with. */
export interface SlackVerifyDb {
  $queryRaw<T = unknown>(query: Prisma.Sql): Promise<T>;
}

export interface SlackTableComparison {
  readonly table: SlackChannelTable;
  readonly slackRows: number;
  readonly channelRows: number;
  readonly missingInChannel: number;
  readonly missingInSlack: number;
  readonly differing: number;
  readonly sample: readonly SlackRowDifference[];
}

export interface SlackRowDifference {
  readonly kind: 'missing_in_channel' | 'missing_in_slack' | 'differing';
  /** The row's numeric id in `slack_*`, or null when it has none. */
  readonly slackId: string | null;
  /** The copy's numeric id in `channel_*`, or null when it has none. */
  readonly channelId: string | null;
  /** The columns that differ, for `differing`. */
  readonly columns: readonly string[];
}

interface Projection {
  /** Key columns, then value columns, named alike on both sides. */
  readonly keys: readonly string[];
  readonly values: readonly string[];
  readonly slack: Prisma.Sql;
  readonly channel: Prisma.Sql;
}

const EVENT_VALUES = [
  'event_type',
  'event_time',
  'conversation_id',
  'thread_id',
  'message_id',
  'sender_id',
  'sender_realm',
  'enterprise_id',
  'text_enc',
  'key_version',
  'file_count',
  'published_at',
  'publish_attempts',
  'last_publish_attempt_at',
  'abandoned_at',
  'dispatch_claimed_at',
  'dispatch_claim_token',
  'dispatch_attempts',
  'dispatch_send_started_at',
  'dispatch_outcome',
  'status_posted_at',
  'dispatch_completed_at',
  'created_at',
  'updated_at',
] as const;

const DISPATCH_SHARED = [
  'user_id',
  'remote_id',
  'relay_device_id',
  'chat_id',
  'user_message_id',
  'worktree_id',
  'delivery',
  'sent_at',
  'source',
  'reply_claim_token',
  'reply_claimed_at',
  'reply_attempts',
  'final_kind',
  'final_reserved_at',
  'final_posted_at',
  'approval_reserved_at',
  'approval_posted_at',
  'reply_outcome',
  'reply_completed_at',
  'follow_ups_stopped_at',
  'result_expected_at',
  'result_message_id',
  'result_kind',
  'result_reserved_at',
  'result_posted_at',
  'tracking_state',
  'tracking_started_at',
  'tracking_checked_at',
  'tracking_wake_requested_at',
  'tracking_woken_at',
  'tracking_card_edited_at',
  'tracking_post_count',
  'created_at',
  'updated_at',
] as const;

const UPDATE_SHARED = [
  'chat_id',
  'kind',
  'status_kind',
  'attempts',
  'reserved_at',
  'posted_at',
  'card_edited_at',
  'completed_at',
  'created_at',
  'updated_at',
] as const;

function raw(names: readonly string[], alias: string): Prisma.Sql {
  return Prisma.raw(names.map((name) => `${alias}."${name}"`).join(', '));
}

const PROJECTIONS: { readonly [T in SlackChannelTable]: Projection } = {
  events: {
    keys: ['realm', 'event_key'],
    values: EVENT_VALUES,
    slack: Prisma.sql`
      SELECT s."id", s."team_id" || ':' || s."app_id" AS "realm",
             s."event_id" AS "event_key",
             CASE s."event_type" WHEN 'app_mention' THEN 'mention'
                  WHEN 'message' THEN 'follow_up' ELSE s."event_type" END
               AS "event_type",
             s."event_time", s."channel_id" AS "conversation_id",
             s."thread_ts" AS "thread_id", s."message_ts" AS "message_id",
             s."sender_user_id" AS "sender_id",
             s."sender_team_id" AS "sender_realm",
             ${raw(EVENT_VALUES.slice(7), 's')}
        FROM "slack_events" s`,
    channel: Prisma.sql`
      SELECT c."id", c."realm", c."event_key", ${raw(EVENT_VALUES, 'c')}
        FROM "channel_events" c WHERE c."channel" = 'slack'`,
  },
  dispatches: {
    keys: ['realm', 'event_key'],
    values: [
      'conversation_id',
      'thread_id',
      'message_id',
      'sender_id',
      'link_external_id',
      'final_message_ref',
      'platform_retry_at',
      'result_message_ref',
      ...DISPATCH_SHARED,
    ],
    slack: Prisma.sql`
      SELECT s."id", s."team_id" || ':' || s."app_id" AS "realm",
             s."event_id" AS "event_key", s."channel_id" AS "conversation_id",
             s."thread_ts" AS "thread_id", s."message_ts" AS "message_id",
             s."sender_user_id" AS "sender_id",
             (SELECT l."external_id" FROM "slack_account_links" l
               WHERE l."id" = s."slack_account_link_id") AS "link_external_id",
             s."final_message_ts" AS "final_message_ref",
             s."slack_retry_at" AS "platform_retry_at",
             s."result_message_ts" AS "result_message_ref",
             ${raw(DISPATCH_SHARED, 's')}
        FROM "slack_mention_dispatches" s`,
    channel: Prisma.sql`
      SELECT c."id", c."realm", c."event_key", c."conversation_id",
             c."thread_id", c."message_id", c."sender_id",
             (SELECT l."external_id" FROM "channel_account_links" l
               WHERE l."id" = c."channel_account_link_id") AS "link_external_id",
             c."final_message_ref", c."platform_retry_at",
             c."result_message_ref", ${raw(DISPATCH_SHARED, 'c')}
        FROM "channel_dispatches" c WHERE c."channel" = 'slack'`,
  },
  updates: {
    keys: ['realm', 'event_key', 'seq'],
    values: ['message_id', 'message_ref', ...UPDATE_SHARED],
    slack: Prisma.sql`
      SELECT u."id", d."team_id" || ':' || d."app_id" AS "realm",
             d."event_id" AS "event_key", u."seq",
             CASE WHEN u."message_id" LIKE 'expired:%' THEN 'expired:'
                  ELSE u."message_id" END AS "message_id",
             u."message_ts" AS "message_ref", ${raw(UPDATE_SHARED, 'u')}
        FROM "slack_dispatch_updates" u
        JOIN "slack_mention_dispatches" d ON d."id" = u."slack_mention_dispatch_id"`,
    channel: Prisma.sql`
      SELECT u."id", d."realm", d."event_key", u."seq",
             CASE WHEN u."message_id" LIKE 'expired:%' THEN 'expired:'
                  ELSE u."message_id" END AS "message_id",
             u."message_ref", ${raw(UPDATE_SHARED, 'u')}
        FROM "channel_dispatch_updates" u
        JOIN "channel_dispatches" d ON d."id" = u."channel_dispatch_id"
       WHERE d."channel" = 'slack'`,
  },
  links: {
    keys: ['external_id'],
    values: [
      'user_id',
      'realm',
      'external_user_id',
      'enterprise_id',
      'realm_name',
      'agent_remote_identity_id',
      'agent_connection_id',
      'linked_at',
      'unlinked_at',
      'unlink_reason',
      'created_at',
      'updated_at',
    ],
    slack: Prisma.sql`
      SELECT s."id", s."external_id", s."user_id",
             s."slack_install_team_id" || ':' || s."slack_app_id" AS "realm",
             s."slack_user_team_id" || ':' || s."slack_user_id"
               AS "external_user_id",
             s."slack_enterprise_id" AS "enterprise_id",
             s."slack_team_name" AS "realm_name",
             s."agent_remote_identity_id", s."agent_connection_id",
             s."linked_at", s."unlinked_at", s."unlink_reason",
             s."created_at", s."updated_at"
        FROM "slack_account_links" s`,
    channel: Prisma.sql`
      SELECT c."id", c."external_id", c."user_id", c."realm",
             c."external_user_id", c."enterprise_id", c."realm_name",
             c."agent_remote_identity_id", c."agent_connection_id",
             c."linked_at", c."unlinked_at", c."unlink_reason",
             c."created_at", c."updated_at"
        FROM "channel_account_links" c WHERE c."channel" = 'slack'`,
  },
  notices: {
    keys: ['realm', 'external_user_id'],
    values: ['last_sent_at', 'last_reason', 'created_at', 'updated_at'],
    slack: Prisma.sql`
      SELECT s."id", s."team_id" || ':' || s."app_id" AS "realm",
             s."slack_user_id" AS "external_user_id", s."last_sent_at",
             s."last_reason", s."created_at", s."updated_at"
        FROM "slack_setup_notices" s`,
    channel: Prisma.sql`
      SELECT c."id", c."realm", c."external_user_id", c."last_sent_at",
             c."last_reason", c."created_at", c."updated_at"
        FROM "channel_setup_notices" c WHERE c."channel" = 'slack'`,
  },
  attempts: {
    keys: ['state_hash'],
    values: [
      'flow',
      'nonce_hash',
      'session_id',
      'brand',
      'frontend_origin',
      'redirect_uri',
      'user_id',
      'agent_remote_identity_id',
      'expires_at',
      'consumed_at',
      'created_at',
      'updated_at',
    ],
    slack: Prisma.sql`
      SELECT s."id", s."state_hash", 'oidc' AS "flow", s."nonce_hash",
             s."session_id", s."brand", s."frontend_origin", s."redirect_uri",
             s."user_id", s."agent_remote_identity_id", s."expires_at",
             s."consumed_at", s."created_at", s."updated_at"
        FROM "slack_link_attempts" s
      UNION ALL
      SELECT -s."id", s."token_hash", 'connect_intent', NULL, NULL, NULL,
             NULL, NULL, s."user_id", s."agent_remote_identity_id",
             s."expires_at", s."consumed_at", s."created_at", s."updated_at"
        FROM "slack_connect_intents" s`,
    channel: Prisma.sql`
      SELECT c."id", c."state_hash", c."flow", c."nonce_hash", c."session_id",
             c."brand", c."frontend_origin", c."redirect_uri", c."user_id",
             c."agent_remote_identity_id", c."expires_at", c."consumed_at",
             c."created_at", c."updated_at"
        FROM "channel_link_attempts" c WHERE c."channel" = 'slack'`,
  },
};

function isCountRow(row: unknown): row is Record<string, bigint> {
  return typeof row === 'object' && row !== null;
}

function joined(projection: Projection): Prisma.Sql {
  const on = Prisma.raw(
    projection.keys.map((key) => `a."${key}" = b."${key}"`).join(' AND '),
  );
  return Prisma.sql`
    FROM (${projection.slack}) a
    FULL OUTER JOIN (${projection.channel}) b ON ${on}`;
}

function differs(projection: Projection): Prisma.Sql {
  return Prisma.raw(
    projection.values
      .map((value) => `a."${value}" IS DISTINCT FROM b."${value}"`)
      .join(' OR '),
  );
}

function differingColumns(projection: Projection): Prisma.Sql {
  return Prisma.raw(
    `CASE WHEN a."id" IS NULL OR b."id" IS NULL THEN ARRAY[]::text[] ELSE array_remove(ARRAY[${projection.values
      .map(
        (value) =>
          `CASE WHEN a."${value}" IS DISTINCT FROM b."${value}" THEN '${value}' END`,
      )
      .join(', ')}]::text[], NULL) END`,
  );
}

/** Compares one table pair; `sampleLimit` caps the listed differences. */
export async function compareSlackChannelTable(
  db: SlackVerifyDb,
  table: SlackChannelTable,
  sampleLimit: number,
): Promise<SlackTableComparison> {
  const projection = PROJECTIONS[table];
  const counted = await db.$queryRaw<unknown[]>(Prisma.sql`
    SELECT count(a."id") AS "slack_rows",
           count(b."id") AS "channel_rows",
           count(*) FILTER (WHERE b."id" IS NULL) AS "missing_in_channel",
           count(*) FILTER (WHERE a."id" IS NULL) AS "missing_in_slack",
           count(*) FILTER (WHERE a."id" IS NOT NULL AND b."id" IS NOT NULL
                              AND (${differs(projection)})) AS "differing"
    ${joined(projection)}
  `);
  const row = counted[0];
  if (!isCountRow(row)) throw new Error('verify: no count row');
  const sample =
    sampleLimit <= 0
      ? []
      : await db.$queryRaw<
          {
            kind: SlackRowDifference['kind'];
            slack_id: string | null;
            channel_id: string | null;
            columns: string[];
          }[]
        >(Prisma.sql`
          SELECT CASE WHEN b."id" IS NULL THEN 'missing_in_channel'
                      WHEN a."id" IS NULL THEN 'missing_in_slack'
                      ELSE 'differing' END AS "kind",
                 a."id"::text AS "slack_id", b."id"::text AS "channel_id",
                 ${differingColumns(projection)} AS "columns"
          ${joined(projection)}
           WHERE a."id" IS NULL OR b."id" IS NULL OR (${differs(projection)})
           ORDER BY coalesce(a."id", b."id")
           LIMIT ${sampleLimit}
        `);
  return {
    table,
    slackRows: Number(row.slack_rows),
    channelRows: Number(row.channel_rows),
    missingInChannel: Number(row.missing_in_channel),
    missingInSlack: Number(row.missing_in_slack),
    differing: Number(row.differing),
    sample: sample.map((difference) => ({
      kind: difference.kind,
      slackId: difference.slack_id,
      channelId: difference.channel_id,
      columns: difference.columns,
    })),
  };
}

/** Whether a comparison found the two sides equal. */
export function slackTableMatches(comparison: SlackTableComparison): boolean {
  return (
    comparison.missingInChannel === 0 &&
    comparison.missingInSlack === 0 &&
    comparison.differing === 0
  );
}
