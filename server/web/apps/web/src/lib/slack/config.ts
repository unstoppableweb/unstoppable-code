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

export function readSlackAppId(): string | null {
  const appId = process.env.SLACK_APP_ID?.trim();
  if (!appId) return null;
  if (!isSlackId(appId)) {
    log.warn('SLACK_APP_ID is not a Slack app id');
    return null;
  }
  return appId;
}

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
  readonly url: string;
}

type Env = Record<string, string | undefined>;

const SLACK_EVENTS_FORWARD_PATHS: ReadonlySet<string> = new Set([
  '/api/v1/slack/events',
  '/agent/v1/slack/events',
]);

let warnedTeamIdsRaw: string | null = null;
let warnedForwardUrlRaw: string | null = null;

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
      log.warn('SLACK_EVENTS_FORWARD_URL is invalid; forwarding is off');
    }
    return null;
  }
  return `${url.origin}${url.pathname}`;
}

export function readSlackEventsForwardConfig(
  env: Env = process.env,
): SlackEventsForwardConfig | null {
  const teamIds = readSlackForwardedTeamIds(env);
  if (teamIds.size === 0) return null;
  const url = readSlackEventsForwardUrl(env);
  if (url === null) return null;
  return { teamIds, url };
}
