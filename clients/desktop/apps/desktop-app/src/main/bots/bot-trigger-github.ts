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

export const GITHUB_CAUGHT_UP_GAP_MS = 15 * 60_000;
const OBSERVE_DEADLINE_MS = 10_000;
const LOGIN_RETRY_MS = 5 * 60_000;
const MAX_CHECK_NAMES = 20;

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
      occurredAt: latest([advance.previousCapturedAt], current.capturedAt),
      title: `PR #${number}: review requested from you`,
      body: `You’re asked to review ${where}.`,
    });
  return { events, caughtUp };
}

const login: {
  pending: Promise<string | null> | null;
  retryAt: number;
  failedGeneration: number | null;
} = { pending: null, retryAt: 0, failedGeneration: null };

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
    if (!bot.pins.some((pin) => pin.projectId === projectId)) continue;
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
