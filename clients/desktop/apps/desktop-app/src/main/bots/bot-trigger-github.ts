/**
 * CAN-10219 (Bot triggers S4): GitHub events on the person's pull requests
 * start a Bot. The source is the app's own PR poller: each time it advances
 * a tracked PR's snapshot (a worktree branch's PR) it hands the change here
 * before the snapshot moves, so no GitHub read is added. A CI failure, a
 * merge or a review request on a PR the person wrote or is asked to review,
 * in a project a Bot pins, goes to that Bot through trigger delivery
 * (CAN-10217), which stores it once per GitHub transition and re-checks the
 * release switch and the Bot's toggle when it stores and when it sends.
 */
import { createHash } from 'node:crypto';
import type { BotId } from '@canopy/protocol/chat-targets';
import {
  isBotTriggerEventOn,
  type BotTriggerEventKind,
} from '@canopy/protocol/bots/bot-triggers';
import type { PersistedPrSnapshotFileV1 } from '@canopy/protocol/github-pr-state';
import {
  isFailingCheck,
  type PrAdvanceObservation,
} from '../lib/github-pr-hook-state';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { isBotTriggersEnabled } from './bot-triggers-rollout';
import {
  catchUpBotTriggerEvents,
  deliverBotTriggerEvent,
  type BotTriggerDeliveryResult,
} from './bot-trigger-delivery';

type GitHubKind = BotTriggerEventKind<'github'>;

/** A poll this long after the last one was missed: its events catch up. */
export const GITHUB_CAUGHT_UP_GAP_MS = 15 * 60_000;
/** How long a PR advance waits for its Bot events to be stored. */
const OBSERVE_DEADLINE_MS = 10_000;
/** After the login can't be read, advances skip it this long. */
const LOGIN_RETRY_MS = 5 * 60_000;
const MAX_CHECK_NAMES = 20;

/** One event's GitHub content; delivery adds the Bot and the source. */
export interface GitHubTriggerContent {
  readonly kind: GitHubKind;
  readonly dedupeKey: string;
  readonly itemKey: string;
  readonly occurredAt: string;
  readonly title: string;
  readonly url: string;
  readonly body: string;
}

const lower = (login: string): string => login.toLowerCase();

function reviewerLogins(snapshot: PersistedPrSnapshotFileV1 | null): string[] {
  return (snapshot?.pr.requestedReviewers ?? []).map((one) => lower(one.login));
}

/** What changed, for anyone: the events this advance could start. */
function candidateKinds(advance: PrAdvanceObservation): GitHubKind[] {
  const kinds: GitHubKind[] = [];
  if (advance.triggers.includes('pr:checks:finished:has-fail'))
    kinds.push('ci_failed');
  if (advance.triggers.includes('pr:merged')) kinds.push('pr_merged');
  const before = new Set(reviewerLogins(advance.previousSnapshot));
  if (
    reviewerLogins(advance.currentSnapshot).some((login) => !before.has(login))
  )
    kinds.push('review_requested');
  return kinds;
}

function latest(times: readonly (string | null)[], fallback: string): string {
  let best = fallback;
  let bestAt = Number.NEGATIVE_INFINITY;
  for (const time of times) {
    const at = time === null ? Number.NaN : Date.parse(time);
    if (Number.isFinite(at) && at > bestAt) {
      best = new Date(at).toISOString();
      bestAt = at;
    }
  }
  return best;
}

/**
 * The events this advance starts for the person signed in as `login`, each
 * keyed by its GitHub content so reading the same change again (after a
 * restart, or in a second worktree) gives the same key. `caughtUp` when the
 * poll before this one was more than 15 minutes earlier, or this is the
 * first read of this PR on a branch already tracked: what it shows may be
 * old.
 */
export function githubBotTriggerEvents(
  advance: PrAdvanceObservation,
  login: string,
): { events: GitHubTriggerContent[]; caughtUp: boolean } {
  const current = advance.currentSnapshot;
  const viewer = lower(login);
  const reviewers = reviewerLogins(current);
  const mine =
    (current.pr.author !== null && lower(current.pr.author.login) === viewer) ||
    reviewers.includes(viewer);
  const caughtUp =
    advance.previousSnapshot === null ||
    Date.parse(current.capturedAt) -
      Date.parse(advance.previousSnapshot.capturedAt) >
      GITHUB_CAUGHT_UP_GAP_MS;
  if (!mine) return { events: [], caughtUp };
  const repo = lower(current.repository.fullName);
  const { number, htmlUrl, title } = current.pr;
  const where = `“${title}” in ${current.repository.fullName}`;
  const item = `${repo}#${number}`;
  const base = { itemKey: `github:${item}`, url: htmlUrl };
  const kinds = candidateKinds(advance);
  const events: GitHubTriggerContent[] = [];
  if (kinds.includes('ci_failed')) {
    const checks = current.checks?.items ?? [];
    const failing = checks.filter(isFailingCheck).map((check) => check.name);
    const set = checks
      .map((check) => [check.id, check.conclusion, check.completedAt])
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    const generation = createHash('sha256')
      .update(
        JSON.stringify([
          current.checks?.headSha ?? current.branch.headSha,
          set,
        ]),
      )
      .digest('hex')
      .slice(0, 32);
    const more = failing.length > 1 ? ` and ${failing.length - 1} more` : '';
    events.push({
      ...base,
      kind: 'ci_failed',
      dedupeKey: `ci_failed:${item}:${generation}`,
      occurredAt: latest(
        checks.map((check) => check.completedAt),
        current.capturedAt,
      ),
      title: (failing.length === 0
        ? `PR #${number}: CI failed`
        : `PR #${number}: CI failed on ${failing[0]}${more}`
      ).slice(0, 500),
      body: `Checks failed on ${where}: ${failing.slice(0, MAX_CHECK_NAMES).join(', ') || 'see the pull request'}.`,
    });
  }
  if (kinds.includes('pr_merged'))
    events.push({
      ...base,
      kind: 'pr_merged',
      dedupeKey: `pr_merged:${item}:${current.pr.mergeCommitSha ?? current.pr.mergedAt ?? 'merged'}`,
      occurredAt: latest([current.pr.mergedAt], current.capturedAt),
      title: `PR #${number} merged`,
      body: `${where} was merged into ${current.branch.baseRefName}.`,
    });
  const before = new Set(reviewerLogins(advance.previousSnapshot));
  if (reviewers.includes(viewer) && !before.has(viewer))
    events.push({
      ...base,
      kind: 'review_requested',
      dedupeKey: `review_requested:${item}:${viewer}:${current.branch.headSha}`,
      // Asked at some point since the poll before: the earliest it can be,
      // so catching up keeps a merge or a failure seen in the same read.
      occurredAt: latest([advance.previousCapturedAt], current.capturedAt),
      title: `PR #${number}: review requested from you`,
      body: `You’re asked to review ${where}.`,
    });
  return { events, caughtUp };
}

const login: {
  pending: Promise<string | null> | null;
  retryAt: number;
  /** The GitHub credential the failure was for; a new one retries at once. */
  failedGeneration: number | null;
} = { pending: null, retryAt: 0, failedGeneration: null };

/**
 * The app's one cached read of who is signed in (PR reconcile's), shared by
 * every advance waiting on it; after a failure, none is tried for a while
 * unless the GitHub credential changes.
 */
async function viewerLogin(): Promise<string | null> {
  const { getGitHubBroker } = await import('../lib/github-broker');
  const generation = getGitHubBroker().getCredentialGeneration();
  if (generation === login.failedGeneration && Date.now() < login.retryAt)
    return null;
  login.pending ??= import('../lib/github-pr-reconcile')
    .then(({ getViewerLogin }) => getViewerLogin())
    .then((value) => {
      if (value === null) {
        login.retryAt = Date.now() + LOGIN_RETRY_MS;
        login.failedGeneration = generation;
      }
      return value;
    })
    .finally(() => {
      login.pending = null;
    });
  return login.pending;
}

async function listeningBots(
  projectId: string,
  kinds: readonly GitHubKind[],
): Promise<{ botId: BotId; kinds: GitHubKind[] }[]> {
  const { readBotPinsInScope, readVisibleBots } =
    await import('./bot-services-runtime');
  const { readBotSettingsForArchive } = await import('./bot-settings');
  const listening: { botId: BotId; kinds: GitHubKind[] }[] = [];
  for (const bot of await readVisibleBots()) {
    // CAN-10646: the default Bot listens too, on its own pinned projects.
    if (!bot.pins.some((pin) => pin.projectId === projectId)) continue;
    // CAN-10694: a pin outside the Bot's scope wakes nothing. A scope that
    // can't be read keeps the pin, as an unknown owner does.
    const pins = await readBotPinsInScope(bot).catch(() => bot.pins);
    if (!pins.some((pin) => pin.projectId === projectId)) continue;
    const triggers = await readBotSettingsForArchive(bot.botId, {
      strictRead: true,
    }).then(
      (settings) => settings.triggers,
      () => null,
    );
    if (triggers === null) continue;
    const on = kinds.filter((kind) =>
      isBotTriggerEventOn(triggers, 'github', kind),
    );
    if (on.length > 0) listening.push({ botId: bot.botId, kinds: on });
  }
  return listening;
}

async function deliver(
  projectId: string,
  advance: PrAdvanceObservation,
  kinds: readonly GitHubKind[],
): Promise<void> {
  const bots = await listeningBots(projectId, kinds);
  if (bots.length === 0) return;
  const viewer = await viewerLogin();
  if (viewer === null) {
    logMainProcessWarn(
      'Bot triggers: a GitHub event was skipped; the GitHub login is unknown',
    );
    return;
  }
  const { events, caughtUp } = githubBotTriggerEvents(advance, viewer);
  for (const { botId, kinds: on } of bots) {
    const values = events
      .filter((event) => on.includes(event.kind))
      .map((event) => ({ ...event, botId, source: 'github' }));
    if (values.length === 0) continue;
    const results: BotTriggerDeliveryResult[] = caughtUp
      ? await catchUpBotTriggerEvents(values)
      : [];
    if (!caughtUp)
      for (const value of values)
        results.push(await deliverBotTriggerEvent(value));
    if (results.some((result) => result.kind === 'refused'))
      logMainProcessWarn(
        'Bot triggers: a GitHub event was refused',
        results.filter((result) => result.kind === 'refused'),
      );
  }
}

/**
 * The PR poller's observer for one project's advance. Never throws, and
 * gives up waiting after 10 seconds so a slow login read or a Bot busy
 * sending never holds up the poll; what it started still finishes.
 */
export async function observeGitHubPrAdvanceForBots(
  projectId: string,
  advance: PrAdvanceObservation,
): Promise<void> {
  if (!isBotTriggersEnabled()) return;
  const kinds = candidateKinds(advance);
  if (kinds.length === 0) return;
  const work = deliver(projectId, advance, kinds).catch((error: unknown) =>
    logMainProcessWarn('Bot triggers: a GitHub event failed', error),
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      logMainProcessWarn(
        'Bot triggers: GitHub events are still being stored after 10 s',
      );
      resolve();
    }, OBSERVE_DEADLINE_MS);
    timer.unref();
  });
  try {
    await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}
