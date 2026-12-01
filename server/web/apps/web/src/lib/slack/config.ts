// ---------------------------------------------------------------------------
// The Slack app's config, shared by the install flow (`app-install.ts`), the
// bot token refresh (`bot-token.ts`) and Sign in with Slack (`link/*`).
//
// - `SLACK_APP_INSTALL_URL` (non-secret) carries the app's client id.
// - `SLACK_APP_CLIENT_SECRET` (secret) finishes both OAuth exchanges.
// - `SLACK_APP_ID` (non-secret, the same in every environment) names the app
//   whose installs and links we trust; only account linking needs it.
//
// Any value missing → that feature reports unavailable.
//
// Event forwarding to staging (CAN-7905), both non-secret and optional, set
// only in production:
//
// - `SLACK_EVENTS_FORWARD_TEAM_IDS`: comma-separated Slack team ids whose
//   events production forwards to staging unchanged, and whose installs and
//   links production refuses. Invalid entries are skipped, valid ones kept.
// - `SLACK_EVENTS_FORWARD_URL`: staging's events URL (`https:`, no user info,
//   query or fragment, path `/api/v1/slack/events` or
//   `/agent/v1/slack/events`). Missing or invalid → forwarding is off, but
//   the team list still guards installs and links.
// ---------------------------------------------------------------------------

import { loggerFor } from '@/lib/logger';
import { isSlackId } from '@/lib/slack/bot-installs';

const log = loggerFor('slack/config');

export interface SlackInstallConfig {
  readonly authorizeUrl: URL;
  readonly clientId: string;
  readonly clientSecret: string;
}

export interface SlackLinkConfig {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly appId: string;
}

/** The app's install config, or `null` when the feature is not configured. */
export function readSlackInstallConfig(): SlackInstallConfig | null {
  const raw = process.env.SLACK_APP_INSTALL_URL?.trim();
  const clientSecret = process.env.SLACK_APP_CLIENT_SECRET?.trim();
  if (!raw || !clientSecret) return null;
  let authorizeUrl: URL;
  try {
    authorizeUrl = new URL(raw);
  } catch {
    log.warn('SLACK_APP_INSTALL_URL is not a valid URL');
    return null;
  }
  const clientId = authorizeUrl.searchParams.get('client_id');
  if (authorizeUrl.protocol !== 'https:' || !clientId) {
    log.warn('SLACK_APP_INSTALL_URL needs https and a client_id');
    return null;
  }
  return { authorizeUrl, clientId, clientSecret };
}

/** `SLACK_APP_ID` when set and shaped like a Slack id, else `null`. */
export function readSlackAppId(): string | null {
  const appId = process.env.SLACK_APP_ID?.trim();
  if (!appId) return null;
  if (!isSlackId(appId)) {
    log.warn('SLACK_APP_ID is not a Slack app id');
    return null;
  }
  return appId;
}

/**
 * Sign in with Slack and the mention resolver's config: the install config
 * plus `SLACK_APP_ID`. `null` when any of them is missing.
 */
export function readSlackLinkConfig(): SlackLinkConfig | null {
  const install = readSlackInstallConfig();
  const appId = readSlackAppId();
  if (!install || !appId) return null;
  return {
    clientId: install.clientId,
    clientSecret: install.clientSecret,
    appId,
  };
}

export interface SlackEventsForwardConfig {
  readonly teamIds: ReadonlySet<string>;
  /** `${origin}${pathname}` of the validated forward URL. */
  readonly url: string;
}

type Env = Record<string, string | undefined>;

const SLACK_EVENTS_FORWARD_PATHS: ReadonlySet<string> = new Set([
  '/api/v1/slack/events',
  '/agent/v1/slack/events',
]);

// Each reader runs per request, so each warning is latched on the raw value
// it warned about: the same bad value warns once per process, a changed value
// warns again.
let warnedTeamIdsRaw: string | null = null;
let warnedForwardUrlRaw: string | null = null;

/**
 * The teams named by `SLACK_EVENTS_FORWARD_TEAM_IDS`, on their own. The
 * install and link guards read this, so they still protect a listed
 * workspace while the forward URL is missing or invalid.
 */
export function readSlackForwardedTeamIds(
  env: Env = process.env,
): ReadonlySet<string> {
  const raw = env.SLACK_EVENTS_FORWARD_TEAM_IDS ?? '';
  const teamIds = new Set<string>();
  let skipped = 0;
  for (const part of raw.split(',')) {
    const entry = part.trim();
    if (entry.length === 0) continue;
    if (isSlackId(entry) && entry.startsWith('T')) teamIds.add(entry);
    else skipped += 1;
  }
  if (skipped > 0 && warnedTeamIdsRaw !== raw) {
    warnedTeamIdsRaw = raw;
    // The count only: entry values never reach the logs.
    log.warn('SLACK_EVENTS_FORWARD_TEAM_IDS has invalid entries; skipped', {
      skipped,
    });
  }
  return teamIds;
}

function readSlackEventsForwardUrl(env: Env): string | null {
  const raw = env.SLACK_EVENTS_FORWARD_URL ?? '';
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  let url: URL | null = null;
  try {
    url = new URL(trimmed);
  } catch {
    url = null;
  }
  if (
    url === null ||
    url.protocol !== 'https:' ||
    url.username !== '' ||
    url.password !== '' ||
    url.search !== '' ||
    url.hash !== '' ||
    trimmed.includes('?') ||
    trimmed.includes('#') ||
    !SLACK_EVENTS_FORWARD_PATHS.has(url.pathname)
  ) {
    if (warnedForwardUrlRaw !== raw) {
      warnedForwardUrlRaw = raw;
      // Never the URL itself.
      log.warn('SLACK_EVENTS_FORWARD_URL is invalid; forwarding is off');
    }
    return null;
  }
  return `${url.origin}${url.pathname}`;
}

/**
 * Production's forward config: the team list and the staging URL. `null`
 * unless the list has a valid entry and the URL is valid.
 */
export function readSlackEventsForwardConfig(
  env: Env = process.env,
): SlackEventsForwardConfig | null {
  const teamIds = readSlackForwardedTeamIds(env);
  if (teamIds.size === 0) return null;
  const url = readSlackEventsForwardUrl(env);
  if (url === null) return null;
  return { teamIds, url };
}
