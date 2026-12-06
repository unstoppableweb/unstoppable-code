// ---------------------------------------------------------------------------
// Slack's dual-write (CAN-9008): the statements that copy Slack rows between
// its own tables and the channel-neutral ones, in either direction.
//
// The table set the `canopy-web-slack-channel-tables` flag names is the
// authority for a job (`mode.ts`): its guarded writes decide, and every
// write is followed, in the same transaction, by a mirror of the rows it
// touched into the other set. A mirror copies whole rows, keyed by Slack's
// own keys (never by numeric ids, which differ between the sets), so it is
// idempotent: running it again, or the backfill over the same rows, writes
// the same values.
//
// Each mirror reads its source rows `FOR NO KEY UPDATE`, so a copy always
// carries the latest committed state: a concurrent writer of the same rows
// finishes first and its own mirror is never overwritten by an older copy.
// (`NO KEY` because inserting a child row, a dispatch or a tracked update,
// takes `KEY SHARE` on its parent, which a plain `FOR UPDATE` would wait on.)
//
// Mapping (`keys.ts`): `realm` is `<team>:<app>`, links key on their
// `external_id` (the same UUID in both sets) and their identity is
// `<user team>:<user>`. A dispatch row's link id is translated through the
// link's `external_id`; a link that no longer exists reads as 0, which no
// row has, so both sets answer "the link is gone". A tracked row's expiry
// update is claimed as `expired:<dispatch id>`, so that message id is
// rewritten with the target row's own id.
// ---------------------------------------------------------------------------

import { Prisma } from '../../../../generated/client';

/** Which table set is the source of a copy. */
export type SlackTableSet = 'slack' | 'channel';

/** What a mirror needs from the transaction it runs in. */
export interface SlackMirrorDb {
  $executeRaw(query: Prisma.Sql): Promise<number>;
}

/** A filter over the source table, which the statement aliases `s`. */
export type SlackMirrorFilter = Prisma.Sql;

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

const SLACK_TO_CHANNEL_EVENT_TYPE = Prisma.sql`CASE s."event_type"
  WHEN 'app_mention' THEN 'mention'
  WHEN 'message' THEN 'follow_up'
  ELSE s."event_type" END`;

const CHANNEL_TO_SLACK_EVENT_TYPE = Prisma.sql`CASE s."event_type"
  WHEN 'mention' THEN 'app_mention'
  WHEN 'follow_up' THEN 'message'
  ELSE s."event_type" END`;

/** The event columns both sets share, by name. */
const EVENT_SHARED_COLUMNS = [
  'event_time',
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

function columns(names: readonly string[], alias?: string): Prisma.Sql {
  return Prisma.raw(
    names
      .map((name) => (alias === undefined ? `"${name}"` : `${alias}."${name}"`))
      .join(', '),
  );
}

/**
 * `DO UPDATE SET ... WHERE` only when a copied column differs, so a copy of
 * an unchanged row writes no new row version.
 */
function upsertChanged(table: string, names: readonly string[]): Prisma.Sql {
  const target = names.map((name) => `"${table}"."${name}"`).join(', ');
  const excluded = names.map((name) => `EXCLUDED."${name}"`).join(', ');
  return Prisma.raw(
    `DO UPDATE SET ${names.map((name) => `"${name}" = EXCLUDED."${name}"`).join(', ')}
     WHERE (${target}) IS DISTINCT FROM (${excluded})`,
  );
}

/**
 * How a copy treats a row the other set already has: `update` makes it equal
 * (the rows the write touched, read `FOR NO KEY UPDATE`); `missing` only inserts a
 * row the other set lacks, without locking the source (a parent a dispatch
 * row needs, whose own writers copy its changes).
 */
export type SlackCopyKind = 'update' | 'missing';

function lockSource(kind: SlackCopyKind, alias: string): Prisma.Sql {
  return kind === 'update'
    ? Prisma.raw(`FOR NO KEY UPDATE OF ${alias}`)
    : Prisma.empty;
}

function onConflict(
  kind: SlackCopyKind,
  table: string,
  names: readonly string[],
): Prisma.Sql {
  return kind === 'update'
    ? upsertChanged(table, names)
    : Prisma.raw('DO NOTHING');
}

const CHANNEL_EVENT_COPIED = [
  'event_type',
  'conversation_id',
  'thread_id',
  'message_id',
  'sender_id',
  'sender_realm',
  ...EVENT_SHARED_COLUMNS,
] as const;

const SLACK_EVENT_COPIED = [
  'event_type',
  'channel_id',
  'thread_ts',
  'message_ts',
  'sender_user_id',
  'sender_team_id',
  ...EVENT_SHARED_COLUMNS,
] as const;

/** Copies the source events `where` selects into the other set. */
export async function mirrorEvents(
  db: SlackMirrorDb,
  from: SlackTableSet,
  where: SlackMirrorFilter,
  kind: SlackCopyKind = 'update',
): Promise<void> {
  if (from === 'slack') {
    await db.$executeRaw(Prisma.sql`
      INSERT INTO "channel_events" (
        "channel", "realm", "event_key", ${columns(CHANNEL_EVENT_COPIED)}
      )
      SELECT 'slack', s."team_id" || ':' || s."app_id", s."event_id",
             ${SLACK_TO_CHANNEL_EVENT_TYPE},
             s."channel_id", s."thread_ts", s."message_ts",
             s."sender_user_id", s."sender_team_id",
             ${columns(EVENT_SHARED_COLUMNS, 's')}
        FROM "slack_events" s
       WHERE ${where}
       ORDER BY s."id"
         ${lockSource(kind, 's')}
      ON CONFLICT ("channel", "realm", "event_key")
        ${onConflict(kind, 'channel_events', CHANNEL_EVENT_COPIED)}
    `);
    return;
  }
  await db.$executeRaw(Prisma.sql`
    INSERT INTO "slack_events" (
      "team_id", "app_id", "event_id", ${columns(SLACK_EVENT_COPIED)}
    )
    SELECT split_part(s."realm", ':', 1), split_part(s."realm", ':', 2),
           s."event_key",
           ${CHANNEL_TO_SLACK_EVENT_TYPE},
           s."conversation_id", s."thread_id", s."message_id",
           s."sender_id", s."sender_realm",
           ${columns(EVENT_SHARED_COLUMNS, 's')}
      FROM "channel_events" s
     WHERE s."channel" = 'slack' AND (${where})
     ORDER BY s."id"
       ${lockSource(kind, 's')}
    ON CONFLICT ("team_id", "app_id", "event_id")
      ${onConflict(kind, 'slack_events', SLACK_EVENT_COPIED)}
  `);
}

/**
 * Deletes up to `limit` target events created before `createdBefore` whose
 * source row is gone (the sweeper's retention delete). Their dispatch rows
 * and updates go with them (cascade).
 */
export async function deleteMirroredEventsGone(
  db: SlackMirrorDb,
  from: SlackTableSet,
  createdBefore: Date,
  limit: number,
): Promise<void> {
  if (from === 'slack') {
    await db.$executeRaw(Prisma.sql`
      DELETE FROM "channel_events" WHERE "id" IN (
        SELECT t."id" FROM "channel_events" t
         WHERE t."channel" = 'slack'
           AND t."created_at" < ${createdBefore}
           AND NOT EXISTS (
             SELECT 1 FROM "slack_events" s
              WHERE s."team_id" = split_part(t."realm", ':', 1)
                AND s."app_id" = split_part(t."realm", ':', 2)
                AND s."event_id" = t."event_key")
         LIMIT ${limit}
      )
    `);
    return;
  }
  await db.$executeRaw(Prisma.sql`
    DELETE FROM "slack_events" WHERE "id" IN (
      SELECT t."id" FROM "slack_events" t
       WHERE t."created_at" < ${createdBefore}
         AND NOT EXISTS (
           SELECT 1 FROM "channel_events" s
            WHERE s."channel" = 'slack'
              AND s."realm" = t."team_id" || ':' || t."app_id"
              AND s."event_key" = t."event_id")
       LIMIT ${limit}
    )
  `);
}

// ---------------------------------------------------------------------------
// Links
// ---------------------------------------------------------------------------

const LINK_SHARED_COLUMNS = [
  'user_id',
  'agent_remote_identity_id',
  'agent_connection_id',
  'linked_at',
  'unlinked_at',
  'unlink_reason',
  'created_at',
  'updated_at',
] as const;

const CHANNEL_LINK_COPIED = [
  'channel',
  'realm',
  'external_user_id',
  'enterprise_id',
  'realm_name',
  ...LINK_SHARED_COLUMNS,
] as const;

const SLACK_LINK_COPIED = [
  'slack_install_team_id',
  'slack_app_id',
  'slack_user_team_id',
  'slack_user_id',
  'slack_enterprise_id',
  'slack_team_name',
  ...LINK_SHARED_COLUMNS,
] as const;

/** Copies the source links `where` selects into the other set. */
export async function mirrorLinks(
  db: SlackMirrorDb,
  from: SlackTableSet,
  where: SlackMirrorFilter,
  kind: SlackCopyKind = 'update',
): Promise<void> {
  if (from === 'slack') {
    await db.$executeRaw(Prisma.sql`
      INSERT INTO "channel_account_links" (
        "external_id", ${columns(CHANNEL_LINK_COPIED)}
      )
      SELECT s."external_id", 'slack',
             s."slack_install_team_id" || ':' || s."slack_app_id",
             s."slack_user_team_id" || ':' || s."slack_user_id",
             s."slack_enterprise_id", s."slack_team_name",
             ${columns(LINK_SHARED_COLUMNS, 's')}
        FROM "slack_account_links" s
       WHERE ${where}
       ORDER BY s."id"
         ${lockSource(kind, 's')}
      ON CONFLICT ("external_id")
        ${onConflict(kind, 'channel_account_links', CHANNEL_LINK_COPIED)}
    `);
    return;
  }
  await db.$executeRaw(Prisma.sql`
    INSERT INTO "slack_account_links" (
      "external_id", ${columns(SLACK_LINK_COPIED)}
    )
    SELECT s."external_id",
           split_part(s."realm", ':', 1), split_part(s."realm", ':', 2),
           split_part(s."external_user_id", ':', 1),
           split_part(s."external_user_id", ':', 2),
           s."enterprise_id", COALESCE(s."realm_name", ''),
           ${columns(LINK_SHARED_COLUMNS, 's')}
      FROM "channel_account_links" s
     WHERE s."channel" = 'slack' AND (${where})
     ORDER BY s."id"
       ${lockSource(kind, 's')}
    ON CONFLICT ("external_id")
      ${onConflict(kind, 'slack_account_links', SLACK_LINK_COPIED)}
  `);
}

// ---------------------------------------------------------------------------
// Dispatch rows and their tracked updates
// ---------------------------------------------------------------------------

const DISPATCH_SHARED_COLUMNS = [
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

const CHANNEL_DISPATCH_COPIED = [
  'channel_event_id',
  'conversation_id',
  'thread_id',
  'message_id',
  'sender_id',
  'channel_account_link_id',
  'final_message_ref',
  'platform_retry_at',
  'result_message_ref',
  ...DISPATCH_SHARED_COLUMNS,
] as const;

const SLACK_DISPATCH_COPIED = [
  'slack_event_id',
  'channel_id',
  'thread_ts',
  'message_ts',
  'sender_user_id',
  'slack_account_link_id',
  'final_message_ts',
  'slack_retry_at',
  'result_message_ts',
  ...DISPATCH_SHARED_COLUMNS,
] as const;

const UPDATE_SHARED_COLUMNS = [
  'seq',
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

const CHANNEL_UPDATE_COPIED = [
  'channel_dispatch_id',
  'message_ref',
  ...UPDATE_SHARED_COLUMNS,
] as const;

const SLACK_UPDATE_COPIED = [
  'slack_mention_dispatch_id',
  'message_ts',
  ...UPDATE_SHARED_COLUMNS,
] as const;

/**
 * Copies the source dispatch rows `where` selects (alias `s`, the source
 * dispatch table) into the other set, and, unless `updates` is false, their
 * tracked updates. Their events and links are copied first only where the
 * other set lacks them (a row recorded before the backfill reached it), with
 * no lock on the source: those rows' own writers copy their changes. A bulk
 * write that changed only dispatch columns passes `updates: false`, so it
 * locks no update row a keyed writer may hold.
 */
export async function mirrorDispatches(
  db: SlackMirrorDb,
  from: SlackTableSet,
  where: SlackMirrorFilter,
  options: { readonly updates?: boolean } = {},
): Promise<void> {
  const withUpdates = options.updates ?? true;
  if (from === 'slack') {
    // The subqueries alias the dispatch table `s` too, so `where` reads it.
    await mirrorEvents(
      db,
      'slack',
      Prisma.sql`s."id" IN (SELECT s."slack_event_id"
                              FROM "slack_mention_dispatches" s
                             WHERE ${where})`,
      'missing',
    );
    await mirrorLinks(
      db,
      'slack',
      Prisma.sql`s."id" IN (SELECT s."slack_account_link_id"
                              FROM "slack_mention_dispatches" s
                             WHERE ${where})`,
      'missing',
    );
    await db.$executeRaw(Prisma.sql`
      INSERT INTO "channel_dispatches" (
        "channel", "realm", "event_key", ${columns(CHANNEL_DISPATCH_COPIED)}
      )
      SELECT 'slack', s."team_id" || ':' || s."app_id", s."event_id",
             e."id", s."channel_id", s."thread_ts", s."message_ts",
             s."sender_user_id",
             COALESCE((SELECT c."id"
                         FROM "slack_account_links" l
                         JOIN "channel_account_links" c
                           ON c."external_id" = l."external_id"
                        WHERE l."id" = s."slack_account_link_id"), 0),
             s."final_message_ts", s."slack_retry_at", s."result_message_ts",
             ${columns(DISPATCH_SHARED_COLUMNS, 's')}
        FROM "slack_mention_dispatches" s
        JOIN "channel_events" e
          ON e."channel" = 'slack'
         AND e."realm" = s."team_id" || ':' || s."app_id"
         AND e."event_key" = s."event_id"
       WHERE ${where}
       ORDER BY s."id"
         FOR NO KEY UPDATE OF s
      ON CONFLICT ("channel", "realm", "event_key")
        ${upsertChanged('channel_dispatches', CHANNEL_DISPATCH_COPIED)}
    `);
    if (!withUpdates) return;
    await db.$executeRaw(Prisma.sql`
      INSERT INTO "channel_dispatch_updates" (
        "chat_id", "message_id", ${columns(CHANNEL_UPDATE_COPIED)}
      )
      SELECT u."chat_id",
             CASE WHEN u."message_id" LIKE 'expired:%'
                  THEN 'expired:' || cd."id"::text
                  ELSE u."message_id" END,
             cd."id", u."message_ts",
             ${columns(UPDATE_SHARED_COLUMNS, 'u')}
        FROM "slack_dispatch_updates" u
        JOIN "slack_mention_dispatches" s ON s."id" = u."slack_mention_dispatch_id"
        JOIN "channel_dispatches" cd
          ON cd."channel" = 'slack'
         AND cd."realm" = s."team_id" || ':' || s."app_id"
         AND cd."event_key" = s."event_id"
       WHERE ${where}
       ORDER BY u."id"
         FOR NO KEY UPDATE OF u
      ON CONFLICT ("chat_id", "message_id")
        ${upsertChanged('channel_dispatch_updates', CHANNEL_UPDATE_COPIED)}
    `);
    return;
  }
  const scoped = Prisma.sql`s."channel" = 'slack' AND (${where})`;
  await mirrorEvents(
    db,
    'channel',
    Prisma.sql`s."id" IN (SELECT s."channel_event_id"
                            FROM "channel_dispatches" s
                           WHERE ${scoped})`,
    'missing',
  );
  await mirrorLinks(
    db,
    'channel',
    Prisma.sql`s."id" IN (SELECT s."channel_account_link_id"
                            FROM "channel_dispatches" s
                           WHERE ${scoped})`,
    'missing',
  );
  await db.$executeRaw(Prisma.sql`
    INSERT INTO "slack_mention_dispatches" (
      "team_id", "app_id", "event_id", ${columns(SLACK_DISPATCH_COPIED)}
    )
    SELECT split_part(s."realm", ':', 1), split_part(s."realm", ':', 2),
           s."event_key",
           e."id", s."conversation_id", s."thread_id", s."message_id",
           s."sender_id",
           COALESCE((SELECT l."id"
                       FROM "channel_account_links" c
                       JOIN "slack_account_links" l
                         ON l."external_id" = c."external_id"
                      WHERE c."id" = s."channel_account_link_id"), 0),
           s."final_message_ref", s."platform_retry_at", s."result_message_ref",
           ${columns(DISPATCH_SHARED_COLUMNS, 's')}
      FROM "channel_dispatches" s
      JOIN "slack_events" e
        ON e."team_id" = split_part(s."realm", ':', 1)
       AND e."app_id" = split_part(s."realm", ':', 2)
       AND e."event_id" = s."event_key"
     WHERE ${scoped}
     ORDER BY s."id"
       FOR NO KEY UPDATE OF s
    ON CONFLICT ("team_id", "app_id", "event_id")
      ${upsertChanged('slack_mention_dispatches', SLACK_DISPATCH_COPIED)}
  `);
  if (!withUpdates) return;
  await db.$executeRaw(Prisma.sql`
    INSERT INTO "slack_dispatch_updates" (
      "chat_id", "message_id", ${columns(SLACK_UPDATE_COPIED)}
    )
    SELECT u."chat_id",
           CASE WHEN u."message_id" LIKE 'expired:%'
                THEN 'expired:' || sd."id"::text
                ELSE u."message_id" END,
           sd."id", u."message_ref",
           ${columns(UPDATE_SHARED_COLUMNS, 'u')}
      FROM "channel_dispatch_updates" u
      JOIN "channel_dispatches" s ON s."id" = u."channel_dispatch_id"
      JOIN "slack_mention_dispatches" sd
        ON sd."team_id" = split_part(s."realm", ':', 1)
       AND sd."app_id" = split_part(s."realm", ':', 2)
       AND sd."event_id" = s."event_key"
     WHERE ${scoped}
     ORDER BY u."id"
       FOR NO KEY UPDATE OF u
    ON CONFLICT ("chat_id", "message_id")
      ${upsertChanged('slack_dispatch_updates', SLACK_UPDATE_COPIED)}
  `);
}

/**
 * Copies the dispatch rows a bulk write (a wake, a stop) just updated, by
 * their source ids, without their updates. The write already holds those
 * rows, so the copy locks nothing more on the source: two bulk writes never
 * meet on rows only one of them changed.
 */
export async function mirrorUpdatedDispatches(
  db: SlackMirrorDb,
  from: SlackTableSet,
  ids: readonly bigint[],
): Promise<void> {
  if (ids.length === 0) return;
  await mirrorDispatches(
    db,
    from,
    Prisma.sql`s."id" = ANY(${ids.map(String)}::bigint[])`,
    { updates: false },
  );
}

// ---------------------------------------------------------------------------
// Setup notices
// ---------------------------------------------------------------------------

/** One Slack sender's notice key. */
export interface SlackNoticeMirrorKey {
  readonly teamId: string;
  readonly appId: string;
  readonly slackUserId: string;
}

/** Copies one sender's notice, or deletes the copy when the source is gone. */
export async function mirrorNotice(
  db: SlackMirrorDb,
  from: SlackTableSet,
  key: SlackNoticeMirrorKey,
): Promise<void> {
  const realm = `${key.teamId}:${key.appId}`;
  if (from === 'slack') {
    await db.$executeRaw(Prisma.sql`
      DELETE FROM "channel_setup_notices" t
       WHERE t."channel" = 'slack' AND t."realm" = ${realm}
         AND t."external_user_id" = ${key.slackUserId}
         AND NOT EXISTS (
           SELECT 1 FROM "slack_setup_notices" s
            WHERE s."team_id" = ${key.teamId} AND s."app_id" = ${key.appId}
              AND s."slack_user_id" = ${key.slackUserId})
    `);
    await mirrorNotices(
      db,
      'slack',
      Prisma.sql`s."team_id" = ${key.teamId} AND s."app_id" = ${key.appId}
             AND s."slack_user_id" = ${key.slackUserId}`,
    );
    return;
  }
  await db.$executeRaw(Prisma.sql`
    DELETE FROM "slack_setup_notices" t
     WHERE t."team_id" = ${key.teamId} AND t."app_id" = ${key.appId}
       AND t."slack_user_id" = ${key.slackUserId}
       AND NOT EXISTS (
         SELECT 1 FROM "channel_setup_notices" s
          WHERE s."channel" = 'slack' AND s."realm" = ${realm}
            AND s."external_user_id" = ${key.slackUserId})
  `);
  await mirrorNotices(
    db,
    'channel',
    Prisma.sql`s."realm" = ${realm} AND s."external_user_id" = ${key.slackUserId}`,
  );
}

const NOTICE_COPIED = [
  'last_sent_at',
  'last_reason',
  'created_at',
  'updated_at',
] as const;

/** Copies the source notices `where` selects into the other set. */
export async function mirrorNotices(
  db: SlackMirrorDb,
  from: SlackTableSet,
  where: SlackMirrorFilter,
): Promise<void> {
  if (from === 'slack') {
    await db.$executeRaw(Prisma.sql`
      INSERT INTO "channel_setup_notices" (
        "channel", "realm", "external_user_id", ${columns(NOTICE_COPIED)}
      )
      SELECT 'slack', s."team_id" || ':' || s."app_id", s."slack_user_id",
             ${columns(NOTICE_COPIED, 's')}
        FROM "slack_setup_notices" s
       WHERE ${where}
       ORDER BY s."id"
         FOR NO KEY UPDATE OF s
      ON CONFLICT ("channel", "realm", "external_user_id")
        ${upsertChanged('channel_setup_notices', NOTICE_COPIED)}
    `);
    return;
  }
  await db.$executeRaw(Prisma.sql`
    INSERT INTO "slack_setup_notices" (
      "team_id", "app_id", "slack_user_id", ${columns(NOTICE_COPIED)}
    )
    SELECT split_part(s."realm", ':', 1), split_part(s."realm", ':', 2),
           s."external_user_id", ${columns(NOTICE_COPIED, 's')}
      FROM "channel_setup_notices" s
     WHERE s."channel" = 'slack' AND (${where})
     ORDER BY s."id"
       FOR NO KEY UPDATE OF s
    ON CONFLICT ("team_id", "app_id", "slack_user_id")
      ${upsertChanged('slack_setup_notices', NOTICE_COPIED)}
  `);
}

/** Deletes up to `limit` target notices last sent before `before` whose source is gone. */
export async function deleteMirroredNoticesGone(
  db: SlackMirrorDb,
  from: SlackTableSet,
  before: Date,
  limit: number,
): Promise<void> {
  if (from === 'slack') {
    await db.$executeRaw(Prisma.sql`
      DELETE FROM "channel_setup_notices" WHERE "id" IN (
        SELECT t."id" FROM "channel_setup_notices" t
         WHERE t."channel" = 'slack' AND t."last_sent_at" < ${before}
           AND NOT EXISTS (
             SELECT 1 FROM "slack_setup_notices" s
              WHERE s."team_id" = split_part(t."realm", ':', 1)
                AND s."app_id" = split_part(t."realm", ':', 2)
                AND s."slack_user_id" = t."external_user_id")
         LIMIT ${limit}
      )
    `);
    return;
  }
  await db.$executeRaw(Prisma.sql`
    DELETE FROM "slack_setup_notices" WHERE "id" IN (
      SELECT t."id" FROM "slack_setup_notices" t
       WHERE t."last_sent_at" < ${before}
         AND NOT EXISTS (
           SELECT 1 FROM "channel_setup_notices" s
            WHERE s."channel" = 'slack'
              AND s."realm" = t."team_id" || ':' || t."app_id"
              AND s."external_user_id" = t."slack_user_id")
       LIMIT ${limit}
    )
  `);
}

// ---------------------------------------------------------------------------
// Link attempts and connect intents
// ---------------------------------------------------------------------------

const ATTEMPT_SHARED_COLUMNS = [
  'user_id',
  'agent_remote_identity_id',
  'expires_at',
  'consumed_at',
  'created_at',
  'updated_at',
] as const;

const CHANNEL_ATTEMPT_COPIED = [
  'channel',
  'flow',
  'nonce_hash',
  'session_id',
  'realm',
  'brand',
  'frontend_origin',
  'redirect_uri',
  ...ATTEMPT_SHARED_COLUMNS,
] as const;

const SLACK_ATTEMPT_COPIED = [
  'nonce_hash',
  'session_id',
  'brand',
  'frontend_origin',
  'redirect_uri',
  ...ATTEMPT_SHARED_COLUMNS,
] as const;

const CHANNEL_INTENT_COPIED = [
  'channel',
  'flow',
  ...ATTEMPT_SHARED_COLUMNS,
] as const;

/**
 * Makes one account's Sign in with Slack attempts and Connect Slack
 * intents in the other set equal the source's: copies every one and deletes
 * the copies whose source is gone (the creating flows delete spent ones).
 */
export async function mirrorUserLinkAttempts(
  db: SlackMirrorDb,
  from: SlackTableSet,
  userId: number,
): Promise<void> {
  await mirrorAttemptsWhere(db, from, Prisma.sql`s."user_id" = ${userId}`);
  if (from === 'slack') {
    await db.$executeRaw(Prisma.sql`
      DELETE FROM "channel_link_attempts" t
       WHERE t."channel" = 'slack' AND t."user_id" = ${userId}
         AND NOT EXISTS (
           SELECT 1 FROM "slack_link_attempts" s
            WHERE t."flow" = 'oidc' AND s."state_hash" = t."state_hash")
         AND NOT EXISTS (
           SELECT 1 FROM "slack_connect_intents" s
            WHERE t."flow" = 'connect_intent' AND s."token_hash" = t."state_hash")
    `);
    return;
  }
  await db.$executeRaw(Prisma.sql`
    DELETE FROM "slack_link_attempts" t
     WHERE t."user_id" = ${userId}
       AND NOT EXISTS (
         SELECT 1 FROM "channel_link_attempts" s
          WHERE s."channel" = 'slack' AND s."flow" = 'oidc'
            AND s."state_hash" = t."state_hash")
  `);
  await db.$executeRaw(Prisma.sql`
    DELETE FROM "slack_connect_intents" t
     WHERE t."user_id" = ${userId}
       AND NOT EXISTS (
         SELECT 1 FROM "channel_link_attempts" s
          WHERE s."channel" = 'slack' AND s."flow" = 'connect_intent'
            AND s."state_hash" = t."token_hash")
  `);
}

/**
 * Copies the source attempts and intents `where` selects (alias `s`, over
 * columns both tables share) into the other set.
 */
export async function mirrorAttemptsWhere(
  db: SlackMirrorDb,
  from: SlackTableSet,
  where: SlackMirrorFilter,
): Promise<void> {
  if (from === 'slack') {
    await db.$executeRaw(Prisma.sql`
      INSERT INTO "channel_link_attempts" (
        "state_hash", ${columns(CHANNEL_ATTEMPT_COPIED)}
      )
      SELECT s."state_hash", 'slack', 'oidc', s."nonce_hash", s."session_id",
             NULL, s."brand", s."frontend_origin", s."redirect_uri",
             ${columns(ATTEMPT_SHARED_COLUMNS, 's')}
        FROM "slack_link_attempts" s
       WHERE ${where}
       ORDER BY s."id"
         FOR NO KEY UPDATE OF s
      ON CONFLICT ("state_hash")
        ${upsertChanged('channel_link_attempts', CHANNEL_ATTEMPT_COPIED)}
    `);
    await db.$executeRaw(Prisma.sql`
      INSERT INTO "channel_link_attempts" (
        "state_hash", ${columns(CHANNEL_INTENT_COPIED)}
      )
      SELECT s."token_hash", 'slack', 'connect_intent',
             ${columns(ATTEMPT_SHARED_COLUMNS, 's')}
        FROM "slack_connect_intents" s
       WHERE ${where}
       ORDER BY s."id"
         FOR NO KEY UPDATE OF s
      ON CONFLICT ("state_hash")
        ${upsertChanged('channel_link_attempts', CHANNEL_INTENT_COPIED)}
    `);
    return;
  }
  await db.$executeRaw(Prisma.sql`
    INSERT INTO "slack_link_attempts" (
      "state_hash", ${columns(SLACK_ATTEMPT_COPIED)}
    )
    SELECT s."state_hash", COALESCE(s."nonce_hash", ''),
           COALESCE(s."session_id", ''), COALESCE(s."brand", ''),
           COALESCE(s."frontend_origin", ''), COALESCE(s."redirect_uri", ''),
           s."user_id", s."agent_remote_identity_id", s."expires_at",
           s."consumed_at", s."created_at", s."updated_at"
      FROM "channel_link_attempts" s
     WHERE s."channel" = 'slack' AND s."flow" = 'oidc'
       AND s."agent_remote_identity_id" IS NOT NULL AND (${where})
     ORDER BY s."id"
       FOR NO KEY UPDATE OF s
    ON CONFLICT ("state_hash")
      ${upsertChanged('slack_link_attempts', SLACK_ATTEMPT_COPIED)}
  `);
  await db.$executeRaw(Prisma.sql`
    INSERT INTO "slack_connect_intents" (
      "token_hash", ${columns(ATTEMPT_SHARED_COLUMNS)}
    )
    SELECT s."state_hash", ${columns(ATTEMPT_SHARED_COLUMNS, 's')}
      FROM "channel_link_attempts" s
     WHERE s."channel" = 'slack' AND s."flow" = 'connect_intent'
       AND s."agent_remote_identity_id" IS NOT NULL AND (${where})
     ORDER BY s."id"
       FOR NO KEY UPDATE OF s
    ON CONFLICT ("token_hash")
      ${upsertChanged('slack_connect_intents', ATTEMPT_SHARED_COLUMNS)}
  `);
}

// ---------------------------------------------------------------------------
// What a reconciling delete would remove (the backfill's guard)
// ---------------------------------------------------------------------------

/** What the backfill's guard reads with. */
export interface SlackMirrorCountDb {
  $queryRaw<T = unknown>(query: Prisma.Sql): Promise<T>;
}

async function countOf(db: SlackMirrorCountDb, query: Prisma.Sql) {
  const rows = await db.$queryRaw<{ n: bigint | number }[]>(query);
  return Number(rows[0]?.n ?? 0);
}

/**
 * How many copies the backfill's `orphans` step would delete from the set
 * that isn't `from`: events and setup notices whose source is gone.
 */
export async function countMirroredOrphans(
  db: SlackMirrorCountDb,
  from: SlackTableSet,
): Promise<number> {
  if (from === 'slack') {
    return countOf(
      db,
      Prisma.sql`SELECT
        (SELECT count(*) FROM "channel_events" t
          WHERE t."channel" = 'slack' AND NOT EXISTS (
            SELECT 1 FROM "slack_events" s
             WHERE s."team_id" = split_part(t."realm", ':', 1)
               AND s."app_id" = split_part(t."realm", ':', 2)
               AND s."event_id" = t."event_key"))
      + (SELECT count(*) FROM "channel_setup_notices" t
          WHERE t."channel" = 'slack' AND NOT EXISTS (
            SELECT 1 FROM "slack_setup_notices" s
             WHERE s."team_id" = split_part(t."realm", ':', 1)
               AND s."app_id" = split_part(t."realm", ':', 2)
               AND s."slack_user_id" = t."external_user_id")) AS "n"`,
    );
  }
  return countOf(
    db,
    Prisma.sql`SELECT
      (SELECT count(*) FROM "slack_events" t WHERE NOT EXISTS (
          SELECT 1 FROM "channel_events" s
           WHERE s."channel" = 'slack'
             AND s."realm" = t."team_id" || ':' || t."app_id"
             AND s."event_key" = t."event_id"))
    + (SELECT count(*) FROM "slack_setup_notices" t WHERE NOT EXISTS (
          SELECT 1 FROM "channel_setup_notices" s
           WHERE s."channel" = 'slack'
             AND s."realm" = t."team_id" || ':' || t."app_id"
             AND s."external_user_id" = t."slack_user_id")) AS "n"`,
  );
}

/**
 * How many link attempts and connect intents the backfill's `attempts` step
 * would delete from the set that isn't `from`.
 */
export async function countMirroredAttemptsGone(
  db: SlackMirrorCountDb,
  from: SlackTableSet,
): Promise<number> {
  if (from === 'slack') {
    return countOf(
      db,
      Prisma.sql`SELECT count(*) AS "n" FROM "channel_link_attempts" t
        WHERE t."channel" = 'slack'
          AND NOT EXISTS (SELECT 1 FROM "slack_link_attempts" s
                           WHERE t."flow" = 'oidc' AND s."state_hash" = t."state_hash")
          AND NOT EXISTS (SELECT 1 FROM "slack_connect_intents" s
                           WHERE t."flow" = 'connect_intent'
                             AND s."token_hash" = t."state_hash")`,
    );
  }
  return countOf(
    db,
    Prisma.sql`SELECT
      (SELECT count(*) FROM "slack_link_attempts" t WHERE NOT EXISTS (
          SELECT 1 FROM "channel_link_attempts" s
           WHERE s."channel" = 'slack' AND s."flow" = 'oidc'
             AND s."state_hash" = t."state_hash"))
    + (SELECT count(*) FROM "slack_connect_intents" t WHERE NOT EXISTS (
          SELECT 1 FROM "channel_link_attempts" s
           WHERE s."channel" = 'slack' AND s."flow" = 'connect_intent'
             AND s."state_hash" = t."token_hash")) AS "n"`,
  );
}
