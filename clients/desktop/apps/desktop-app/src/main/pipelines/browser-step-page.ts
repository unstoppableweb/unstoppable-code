import { mkdir, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { z } from 'zod/v4';
import {
  browserActionSchema,
  type BrowserDispatchAction,
} from '@canopy/agent-actions/families/browser/index';
import { redactUrlQueries } from '@canopy/desktop-instrumentation';
import { reportMainAppError } from '@canopy/desktop-instrumentation/node';
import type { AppAdvisorActionResponse } from '@canopy/desktop-shared/types';
import type { PipelineHostActionResult } from '@canopy/execution-engine/node/pipelines/executor/types';
import type { PipelineHostFailureReason } from '@canopy/execution-engine/pipelines/host-actions';
import {
  browserSiteOf,
  type BrowserStepAction,
} from '@canopy/execution-engine/pipelines/host-browser-actions';
import { sanitizeNavigationUrl } from '../browser/actions/effects';
import { globMatches } from '../browser/actions/wait-for';
import type {
  BrowserService,
  WorkflowBrowserTabGuard,
} from '../browser/browser-service';
import type { WorktreeActionRuntime } from '../canopy-tools/worktree-actions';
import { logMainProcessWarn } from '../lib/main-process-logging';
import type { BrowserStepJournalEntry } from './browser-step-journal';
import {
  browserStepOutputs,
  browserStepReadItems,
  shorten,
  TITLE_MAX,
  type BrowserStepReadBack,
  type BrowserStepReport,
} from './browser-step-outputs';

const LOAD_TIMEOUT_MS = 30_000;
const SETTLE_MS = 300;
const OPEN_POLL_MS = 50;
const OPEN_IDLE_MS = 1_000;
const READ_BACK_TIMEOUT_MS = 5_000;
const LATE_READ_BACK_TIMEOUT_MS = 2_000;
const STOPPED_ANSWER_MS = 1_000;
const SIGNED_OUT_QUICK_MS = 500;
const SIGNED_OUT_FAILED_MS = 1_500;
const PAGE_ANSWER_MS = 5_000;
const DIALOG_MAX = 500;
const ERROR_MAX = 4_000;
const PASSWORD_FIELD = 'input[type="password"]';
const SIGN_IN_PATH =
  /(^|[/._-])(log-?in|sign-?in|sso|authorize|oauth2?|session\/new)([/._-]|$)/i;
const SIGN_IN_PAGE =
  /\/((log-?in|sign-?in)([/.]|$)|(sso|authorize|session\/new)\/?$)/i;
const SIGN_IN_HOST = /^(login|sign-?in|sso)\.[^.]+\./i;
const SIGN_IN_HOST_ELSEWHERE = /^(login|signin|accounts|auth|sso)\./i;

export type UploadVerdict = 'none' | 'no_rule' | 'denied' | 'cannot_wait';

export interface BrowserStepPageInput {
  readonly actions: readonly BrowserStepAction[];
  readonly sites: readonly string[];
  readonly signedOutUrl?: string;
  readonly signedOutLocator?: string;
  readonly service: BrowserService;
  readonly runtime: WorktreeActionRuntime;
  readonly dispatch: (
    action: BrowserDispatchAction,
    runtime: WorktreeActionRuntime,
    browserId: string,
  ) => Promise<AppAdvisorActionResponse>;
  readonly profileId: string;
  readonly actionKey: string;
  readonly artifactsDir: string;
  readonly signal: AbortSignal;
  readonly record: (entry: BrowserStepJournalEntry) => Promise<void>;
  readonly onUploadStart: (
    action: number,
    checks: {
      readonly staysSignedIn: () => Promise<boolean>;
      readonly staysOnSites: () => boolean;
    },
  ) => void;
  readonly uploadHeld: () => boolean;
  readonly endUpload: () => 'sent' | 'not_sent';
  readonly uploadVerdict: () => UploadVerdict;
  readonly beforeAction: () => Promise<void>;
  readonly stopping: () => boolean;
  readonly stoppedByDeadline: () => Promise<boolean>;
  readonly signInNeeded: (url: string) => Promise<string>;
}

type BrowserStepRequest = z.input<typeof browserActionSchema>;

type ActionOutcome =
  | {
      readonly kind: 'ok';
      readonly result: Record<string, unknown>;
      readonly image?: string;
    }
  | {
      readonly kind: 'refused';
      readonly code?: string;
      readonly message: string;
      readonly ran?: true;
    }
  | { readonly kind: 'unknown'; readonly message: string };

type Sight =
  | { readonly kind: 'seen' | 'absent' | 'no_answer' }
  | {
      readonly kind: 'failed';
      readonly message: string;
      readonly invalid: boolean;
    };

class BrowserStepFailure extends Error {
  constructor(
    readonly reason: PipelineHostFailureReason,
    message: string,
    readonly url?: string,
    readonly unsure?: string,
  ) {
    super(message);
    this.name = 'BrowserStepFailure';
  }
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : null;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function readRange(
  action: Extract<BrowserStepAction, { type: 'browser.read_elements' }>,
  read: Record<string, unknown> | null,
  returned: number,
): Pick<BrowserStepReadBack, 'offset' | 'total'> {
  const offset = action.offset ?? 0;
  return {
    offset,
    total: typeof read?.total === 'number' ? read.total : offset + returned,
  };
}

function siteOf(url: string): string {
  const site = browserSiteOf(url);
  if (site !== null) return new URL(site).host;
  return URL.canParse(url) ? new URL(url).protocol : 'an unknown address';
}

function pageAddress(url: string): string {
  if (!URL.canParse(url)) return url;
  const { origin, pathname } = new URL(url);
  return `${origin}${pathname}`;
}

function namesSignIn(url: string): boolean {
  return URL.canParse(url) && SIGN_IN_PATH.test(new URL(url).pathname);
}

function sameDocument(from: string, to: string): boolean {
  if (!URL.canParse(from) || !URL.canParse(to)) return false;
  const [before, after] = [new URL(from), new URL(to)];
  if (after.hash === '' || before.href === after.href) return false;
  before.hash = '';
  after.hash = '';
  return before.href === after.href;
}

function readsPage(type: BrowserStepAction['type']): boolean {
  return (
    type === 'browser.read_elements' ||
    type === 'browser.screenshot' ||
    type === 'browser.scroll'
  );
}

function visitsPage(type: BrowserStepAction['type']): boolean {
  return type === 'browser.open' || type === 'browser.navigate';
}

function changesPage(type: BrowserStepAction['type']): boolean {
  return (
    type === 'browser.click' ||
    type === 'browser.fill' ||
    type === 'browser.type' ||
    type === 'browser.upload_files'
  );
}

const REFUSED_BEFORE_RUNNING: ReadonlySet<string> = new Set([
  'not_found',
  'invalid_payload',
  'invalid_target',
  'validation_failed',
  'authorization_conflict',
  'unsupported_action',
]);

function outcomeOf(
  response: AppAdvisorActionResponse,
  changing: boolean,
): ActionOutcome {
  if (!response.ok) {
    const details = record(record(response.error)?.details);
    const cause = record(details?.error);
    const message =
      text(cause?.message) ??
      response.error?.message ??
      'The browser action failed.';
    const code = text(cause?.code) ?? response.error?.code;
    const ran =
      details?.status === undefined
        ? cause === null && !REFUSED_BEFORE_RUNNING.has(code ?? '')
        : details.status !== 'not_executed';
    return changing && ran
      ? { kind: 'unknown', message }
      : { kind: 'refused', code, message };
  }
  const result = record(response.result) ?? {};
  const receipt = record(result.receipt);
  const dialog = record(result.dialog);
  if (receipt?.status === 'not_executed') {
    const cause = record(receipt.error);
    return {
      kind: 'refused',
      code: text(cause?.code),
      message: text(cause?.message) ?? 'The browser action did not run.',
    };
  }
  if (receipt?.status === 'outcome_unknown' || result.completed === false) {
    const message =
      dialog === null
        ? 'The browser could not tell whether the action finished.'
        : `The page opened a dialog the step can't answer: ${shorten(text(dialog.message) ?? '', DIALOG_MAX)}`;
    return changing
      ? { kind: 'unknown', message }
      : { kind: 'refused', message };
  }
  return { kind: 'ok', result, image: response.toolImageDataUrl };
}

class SiteGuard implements WorkflowBrowserTabGuard {
  readonly stop = new AbortController();
  refusal: { url: string; how: 'navigation' | 'popup' } | null = null;

  constructor(
    private readonly sites: readonly string[],
    private readonly askedToStop: () => boolean,
  ) {}

  stopping(): boolean {
    return this.refusal !== null || this.askedToStop();
  }

  allows(url: string): boolean {
    const site = browserSiteOf(url);
    return site !== null && this.sites.includes(site);
  }

  allowsFrame(url: string): boolean {
    return /^(about|blob|data):/i.test(url) || this.allows(url);
  }

  refused(url: string, how: 'navigation' | 'popup'): void {
    if (this.refusal !== null) return;
    this.refusal = { url, how };
    this.stop.abort();
  }

  failure(): BrowserStepFailure | null {
    if (this.refusal === null) return null;
    const { url, how } = this.refusal;
    return new BrowserStepFailure(
      'navigation_blocked',
      how === 'popup'
        ? `The page tried to open a new window at ${siteOf(url)}. The step stays in one tab, so it stopped.`
        : `The page tried to go to ${siteOf(url)}, which isn't one of the step's sites, so it stopped.`,
      how === 'navigation' ? url : undefined,
    );
  }
}

class BrowserStepPage {
  private readonly guard: SiteGuard;
  private readonly reports: BrowserStepReport[] = [];
  private readBack: BrowserStepReadBack | null = null;
  private screenshotsDir = '';
  private browserId = '';
  private generation: number | undefined;
  private visited = '';
  private checkedUrl = '';
  private clickedAway = false;
  private lastChange: {
    readonly event: 'done' | 'unknown';
    readonly action: number;
    readonly type: string;
  } | null = null;
  private uploadFailure: BrowserStepFailure | null = null;

  constructor(private readonly input: BrowserStepPageInput) {
    this.guard = new SiteGuard(input.sites, input.stopping);
  }

  async run(): Promise<PipelineHostActionResult> {
    const { service, runtime, signal } = this.input;
    signal.throwIfAborted();
    const tab = await service.openWorkflowTab(
      { projectId: runtime.projectId, worktreeId: runtime.worktreeId },
      runtime.cwd,
      this.input.profileId,
      this.guard,
    );
    this.browserId = tab.id;
    this.generation = tab.profile?.runtimeGeneration;
    try {
      return await this.runActions();
    } finally {
      await service
        .closeWorkflowTab(this.browserId)
        .catch((error: unknown) =>
          reportMainAppError(error, { source: 'workflow_browser_tab_close' }),
        );
    }
  }

  private async runActions(): Promise<PipelineHostActionResult> {
    try {
      for (const [index, action] of this.input.actions.entries()) {
        await this.input.beforeAction();
        this.input.signal.throwIfAborted();
        await this.runAction(action, index + 1);
      }
      await this.settle();
      await this.assertSignedIn();
      this.input.signal.throwIfAborted();
      return { status: 'success', outputs: this.outputs() };
    } catch (error) {
      const failure = await this.failureOf(error);
      return {
        status: 'failure',
        failureReason: failure.reason,
        error: shorten(redactUrlQueries(failure.message), ERROR_MAX),
        outputs: this.outputs(),
      };
    }
  }

  private currentUrl(): string {
    return this.input.service.workflowTabSnapshot(this.browserId)?.url ?? '';
  }

  private shownAddress(
    read: Record<string, unknown> | null = null,
  ): Pick<BrowserStepReadBack, 'url' | 'queryRemoved'> {
    const address = text(read?.url) ?? this.currentUrl();
    return {
      url: sanitizeNavigationUrl(address) ?? '',
      queryRemoved: URL.canParse(address) && new URL(address).search !== '',
    };
  }

  private tabClosed(): boolean {
    return this.input.service.workflowTabSnapshot(this.browserId) === null;
  }

  private outputs(): Record<string, string> {
    return browserStepOutputs({
      reports: this.reports,
      readBack: this.readBack,
      finalUrl: this.shownAddress().url,
      screenshotsDir: this.screenshotsDir,
    });
  }

  private assertOnSites(): void {
    const failure = this.guard.failure();
    if (failure !== null) throw failure;
  }

  private async settle(): Promise<void> {
    await delay(SETTLE_MS, undefined, { signal: this.input.signal });
    this.assertOnSites();
  }

  private async send(
    action: BrowserStepRequest,
    changing: boolean,
    signal = AbortSignal.any([this.input.signal, this.guard.stop.signal]),
  ): Promise<ActionOutcome> {
    let onAbort: (() => void) | undefined;
    let answerTimer: NodeJS.Timeout | undefined;
    const stopped = new Promise<ActionOutcome>((resolve) => {
      onAbort = (): void => {
        answerTimer = setTimeout(
          () => resolve({ kind: 'unknown', message: 'The step stopped.' }),
          changing ? STOPPED_ANSWER_MS : 0,
        );
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    });
    const sent = this.input
      .dispatch(
        browserActionSchema.parse({
          ...action,
          expectedRuntimeGeneration: this.generation,
        }),
        { ...this.input.runtime, signal },
        this.browserId,
      )
      .then(
        (response) => outcomeOf(response, changing),
        (error: unknown): ActionOutcome => {
          if (!signal.aborted)
            logMainProcessWarn('A workflow browser action failed', error);
          const message =
            error instanceof Error ? error.message : 'The action failed.';
          return changing
            ? { kind: 'unknown', message }
            : { kind: 'refused', message };
        },
      );
    try {
      return await Promise.race([sent, stopped]);
    } finally {
      clearTimeout(answerTimer);
      if (onAbort) signal.removeEventListener('abort', onAbort);
    }
  }

  private async assertMayChange(): Promise<void> {
    await this.input.beforeAction();
    this.input.signal.throwIfAborted();
    this.assertOnSites();
  }

  private async runAction(
    action: BrowserStepAction,
    number: number,
  ): Promise<void> {
    const changing = changesPage(action.type);
    const entry = { action: number, type: action.type };
    if (
      changing ||
      readsPage(action.type) ||
      (visitsPage(action.type) && this.visited !== '')
    ) {
      await this.assertSignedIn();
      this.input.signal.throwIfAborted();
    }
    if (changing) {
      await this.assertMayChange();
      await this.input.record({ event: 'begin', ...entry });
      try {
        await this.assertMayChange();
      } catch (error) {
        await this.input.record({ event: 'not_executed', ...entry });
        throw error;
      }
      this.clickedAway = true;
    }
    if (action.type === 'browser.upload_files')
      this.input.onUploadStart(number, {
        staysSignedIn: () => this.staysSignedIn(),
        staysOnSites: () => this.guard.refusal === null,
      });
    const performed = await this.perform(action, number, changing);
    const outcome =
      action.type === 'browser.upload_files'
        ? this.uploadOutcome(performed)
        : performed;
    if (changing) {
      const event =
        outcome.kind === 'ok' ||
        (outcome.kind === 'refused' && outcome.ran === true)
          ? 'done'
          : outcome.kind === 'refused'
            ? 'not_executed'
            : 'unknown';
      if (event !== 'not_executed') this.lastChange = { event, ...entry };
      await this.input.record({ event, ...entry });
    }
    const blocked = this.guard.failure();
    this.reports.push({
      ...entry,
      status:
        outcome.kind === 'unknown' && changing
          ? 'unknown'
          : outcome.kind === 'ok' && blocked === null
            ? 'done'
            : 'failed',
      ...(outcome.kind === 'ok' ? { detail: outcome.result } : {}),
    });
    this.input.signal.throwIfAborted();
    if (outcome.kind === 'unknown' && changing)
      throw await this.unknownOutcome(
        number,
        action.type,
        blocked?.message ?? outcome.message,
        blocked,
      );
    if (blocked !== null) throw blocked;
    if (outcome.kind === 'unknown')
      throw await this.unknownOutcome(number, action.type, outcome.message);
    if (outcome.kind === 'refused')
      throw (
        this.uploadFailure ?? this.refusedAction(action.type, number, outcome)
      );
    await this.checkAfter(number, action.type);
  }

  private async perform(
    action: BrowserStepAction,
    number: number,
    changing: boolean,
  ): Promise<ActionOutcome> {
    switch (action.type) {
      case 'browser.open':
      case 'browser.navigate':
        return this.visit(action.url ?? '');
      case 'browser.screenshot':
        return this.screenshot(number);
      case 'browser.read_elements':
        return this.read(action);
      case 'browser.upload_files':
        return this.upload(action, number);
      case 'browser.wait_for': {
        const outcome = await this.send(action, false);
        if (outcome.kind !== 'ok') return outcome;
        const waitFor = record(outcome.result.waitFor);
        return waitFor?.satisfied === false
          ? {
              kind: 'refused',
              message: "What the step waited for didn't appear.",
            }
          : { kind: 'ok', result: { waited_ms: waitFor?.elapsedMs } };
      }
      case 'browser.click':
      case 'browser.fill':
      case 'browser.type':
      case 'browser.scroll': {
        const outcome = await this.send(
          { ...action, actionId: `${this.input.actionKey}-${number}` },
          changing,
        );
        return outcome.kind === 'ok'
          ? this.inputReport(outcome.result)
          : outcome;
      }
    }
  }

  private inputReport(result: Record<string, unknown>): ActionOutcome {
    const receipt = record(result.receipt);
    const effects = record(receipt?.effects);
    const navigation = record(effects?.navigation);
    const scroll = record(effects?.scroll);
    const readback = record(receipt?.readback);
    if (readback?.code === 'invalid_format')
      return {
        kind: 'refused',
        ran: true,
        message: `The field didn't keep the value. It expects ${text(readback.expectedFormat) ?? 'another format'}.`,
      };
    return {
      kind: 'ok',
      result: {
        ...(navigation !== null && navigation.kind !== 'none'
          ? { navigated_to: navigation.url }
          : {}),
        ...(scroll === null ? {} : { at_end: scroll.atEnd }),
      },
    };
  }

  private async opened(before: number): Promise<boolean> {
    const { service, signal } = this.input;
    const until = Date.now() + LOAD_TIMEOUT_MS;
    let busyAt = Date.now();
    while (service.workflowTabPagesOpened(this.browserId) === before) {
      const now = Date.now();
      const snapshot = service.workflowTabSnapshot(this.browserId);
      if (snapshot?.loading === true) busyAt = now;
      if (
        this.guard.refusal !== null ||
        snapshot === null ||
        snapshot.status === 'failed' ||
        now >= until ||
        now - busyAt >= OPEN_IDLE_MS
      )
        return false;
      await delay(OPEN_POLL_MS, undefined, { signal });
    }
    return true;
  }

  private async visit(address: string): Promise<ActionOutcome> {
    const url = URL.canParse(address) ? new URL(address).href : address;
    const { service } = this.input;
    const stays = sameDocument(this.currentUrl(), url);
    const before = service.workflowTabPagesOpened(this.browserId);
    this.visited = url;
    this.clickedAway = false;
    const sent = await this.send({ type: 'browser.navigate', url }, false);
    if (this.guard.refusal !== null || sent.kind !== 'ok') return sent;
    const opened = stays || (await this.opened(before));
    const loaded = await this.send(
      {
        type: 'browser.wait_for',
        loadState: 'domcontentloaded',
        timeoutMs: LOAD_TIMEOUT_MS,
      },
      false,
    );
    const snapshot = service.workflowTabSnapshot(this.browserId);
    if (snapshot?.status === 'failed')
      return {
        kind: 'refused',
        message: snapshot.lastError ?? "The page couldn't be opened.",
      };
    if (loaded.kind !== 'ok') return loaded;
    if (!opened && snapshot?.loading !== true)
      return {
        kind: 'refused',
        message:
          "The address didn't open a page. It may only download a file, which this step doesn't support.",
      };
    if (!opened || record(loaded.result.waitFor)?.satisfied !== true)
      return {
        kind: 'refused',
        message: "The page didn't finish loading in time.",
      };
    return {
      kind: 'ok',
      result: {
        url: sanitizeNavigationUrl(snapshot?.url ?? url),
        title: shorten(snapshot?.title ?? '', TITLE_MAX),
      },
    };
  }

  private async screenshot(number: number): Promise<ActionOutcome> {
    const { artifactsDir } = this.input;
    const outcome = await this.send(
      { type: 'browser.screenshot', saveToAttachments: false },
      false,
    );
    if (outcome.kind !== 'ok') return outcome;
    const encoded = /^data:image\/png;base64,(.+)$/s.exec(
      outcome.image ?? '',
    )?.[1];
    if (encoded === undefined)
      return { kind: 'refused', message: "The page couldn't be captured." };
    const dir = path.join(artifactsDir, 'screenshots');
    const file = `screenshot-${number}.png`;
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, file), Buffer.from(encoded, 'base64'));
    this.screenshotsDir = dir;
    return { kind: 'ok', result: { file } };
  }

  private async read(
    action: Extract<BrowserStepAction, { type: 'browser.read_elements' }>,
  ): Promise<ActionOutcome> {
    const outcome = await this.send(action, false);
    if (outcome.kind !== 'ok') return outcome;
    const found = record(outcome.result.readElements);
    const items = browserStepReadItems(found?.items);
    this.readBack = {
      ...this.shownAddress(found),
      title: text(found?.title) ?? '',
      ...readRange(action, found, items.length),
      items,
    };
    return { kind: 'ok', result: { found: this.readBack.total } };
  }

  private async upload(
    action: Extract<BrowserStepAction, { type: 'browser.upload_files' }>,
    number: number,
  ): Promise<ActionOutcome> {
    let outcome = await this.send(
      { ...action, actionId: `${this.input.actionKey}-${number}` },
      true,
    );
    for (;;) {
      if (outcome.kind !== 'ok') return outcome;
      const receipt = record(outcome.result.receipt);
      const waited = record(record(outcome.result.waitFor)?.observed);
      const transfer = record(waited?.upload) ?? record(receipt?.upload);
      const status = text(transfer?.status);
      const uploadId = text(transfer?.id);
      if (status === 'attached') {
        const files = Array.isArray(transfer?.files) ? transfer.files : [];
        return {
          kind: 'ok',
          result: { files: files.map((file) => text(record(file)?.name)) },
        };
      }
      const cause = record(transfer?.error);
      if (status === 'denied' || status === 'failed' || status === 'cancelled')
        return {
          kind: 'refused',
          code: text(cause?.code),
          message: text(cause?.message) ?? 'The files were not attached.',
        };
      if (uploadId === undefined)
        return {
          kind: 'unknown',
          message: 'The browser lost track of the upload.',
        };
      outcome = await this.send(
        {
          type: 'browser.wait_for',
          upload: { uploadId },
          timeoutMs: LOAD_TIMEOUT_MS,
        },
        false,
      );
      if (outcome.kind === 'refused' && outcome.code === 'timeout')
        outcome = {
          kind: 'ok',
          result: { receipt: { upload: { id: uploadId, status: 'staging' } } },
        };
    }
  }

  private uploadOutcome(performed: ActionOutcome): ActionOutcome {
    const sent = this.input.endUpload() === 'sent';
    if (performed.kind === 'unknown' && !sent)
      return {
        kind: 'refused',
        message: this.input.uploadHeld()
          ? 'The step stopped before the upload was approved.'
          : 'The step stopped before the files were attached.',
      };
    return performed.kind === 'refused' && sent
      ? { kind: 'unknown', message: performed.message }
      : performed;
  }

  private refusedAction(
    type: BrowserStepAction['type'],
    number: number,
    outcome: Extract<ActionOutcome, { kind: 'refused' }>,
  ): BrowserStepFailure {
    if (type === 'browser.upload_files' && outcome.code === 'approval_denied') {
      if (this.input.uploadVerdict() === 'no_rule')
        return new BrowserStepFailure(
          'approval_required',
          `Action ${number} needs approval to upload to ${siteOf(this.currentUrl())}, and nobody can be asked during this run. Allow uploads to this site in your approval rules, then run it again.`,
        );
      if (this.input.uploadVerdict() === 'cannot_wait')
        return new BrowserStepFailure(
          'approval_required',
          `Action ${number} needs approval to upload to ${siteOf(this.currentUrl())}, but this run can't wait for an answer. The app can't confirm where one of its project actions or called workflows came from, so it couldn't continue afterwards. If you're signed out of the app, log in. Otherwise, allow uploads to this site in your approval rules. Then run it again.`,
        );
      return new BrowserStepFailure('upload_refused', outcome.message);
    }
    return new BrowserStepFailure(
      'action_failed',
      `Action ${number} (${type}) failed: ${outcome.message}`,
    );
  }

  private async assertSignedIn(): Promise<void> {
    this.assertOnSites();
    if (
      this.onSignInPage() ||
      (await this.showsSignedOut()) ||
      (await this.showsPasswordField())
    )
      throw new BrowserStepFailure('needs_sign_in', '');
    this.assertOnSites();
  }

  private async staysSignedIn(): Promise<boolean> {
    try {
      this.assertOnSites();
      if (
        !this.onSignInPage() &&
        !(await this.showsSignedOut()) &&
        !(await this.shows(PASSWORD_FIELD, 'for a password field'))
      )
        return true;
      this.uploadFailure = new BrowserStepFailure('needs_sign_in', '');
    } catch (error) {
      if (!(error instanceof BrowserStepFailure)) throw error;
      this.uploadFailure = error;
    }
    return false;
  }

  private onSignInPage(): boolean {
    const url = this.currentUrl();
    const elsewhere = siteOf(url) !== siteOf(this.visited);
    if (
      pageAddress(url) !== pageAddress(this.visited) &&
      (!this.clickedAway || elsewhere)
    ) {
      if (elsewhere || !namesSignIn(this.visited))
        return this.isSignInAddress(url, elsewhere);
      if (this.matchesSignedOut(url)) return true;
    }
    if (!URL.canParse(url)) return false;
    const { hostname, pathname } = new URL(url);
    return SIGN_IN_PAGE.test(pathname) || SIGN_IN_HOST.test(hostname);
  }

  private async showsPasswordField(): Promise<boolean> {
    const outcome = await this.send(
      { type: 'browser.read_elements', locator: PASSWORD_FIELD, limit: 1 },
      false,
    );
    return (
      (outcome.kind !== 'ok' ||
        record(outcome.result.readElements)?.total !== 0) &&
      (await this.shows(PASSWORD_FIELD, 'for a password field'))
    );
  }

  private async checkAfter(
    number: number,
    type: BrowserStepAction['type'],
  ): Promise<void> {
    this.assertOnSites();
    const dialog = this.input.service.getDialog(this.browserId);
    if (dialog !== null)
      throw new BrowserStepFailure(
        'action_failed',
        `The page opened a dialog after action ${number}, and the step can't answer it: ${shorten(dialog.message, DIALOG_MAX)}`,
      );
    const url = this.currentUrl();
    const moved = url !== this.checkedUrl;
    this.checkedUrl = url;
    if (visitsPage(type)) return this.assertSignedIn();
    if (!moved && !changesPage(type)) return;
    if (this.onSignInPage() || (await this.showsSignedOut()))
      throw new BrowserStepFailure('needs_sign_in', '');
    this.assertOnSites();
  }

  private async look(locator: string, timeoutMs: number): Promise<Sight> {
    const outcome = await this.send(
      { type: 'browser.wait_for', locator, state: 'visible', timeoutMs },
      false,
      AbortSignal.timeout(timeoutMs + 1_000),
    );
    if (outcome.kind !== 'ok')
      return {
        kind: 'failed',
        message: outcome.message,
        invalid:
          outcome.kind === 'refused' && outcome.code === 'target_not_found',
      };
    const waitFor = record(outcome.result.waitFor);
    if (waitFor?.satisfied === true) return { kind: 'seen' };
    return {
      kind:
        record(waitFor?.observed)?.matchCount === undefined
          ? 'no_answer'
          : 'absent',
    };
  }

  private async sees(locator: string, timeoutMs: number): Promise<boolean> {
    return (await this.look(locator, timeoutMs)).kind === 'seen';
  }

  private async shows(locator: string, what: string): Promise<boolean> {
    const until = Date.now() + PAGE_ANSWER_MS;
    let sight = await this.look(locator, SIGNED_OUT_QUICK_MS);
    while (sight.kind === 'no_answer' && Date.now() < until) {
      this.input.signal.throwIfAborted();
      sight = await this.look(locator, SIGNED_OUT_QUICK_MS);
    }
    if (sight.kind === 'seen' || sight.kind === 'absent')
      return sight.kind === 'seen';
    this.input.signal.throwIfAborted();
    this.assertOnSites();
    throw new BrowserStepFailure(
      sight.kind === 'failed' && sight.invalid
        ? 'validation_failed'
        : 'action_failed',
      `The step couldn't check the page ${what}, so it stopped. ${sight.kind === 'failed' ? sight.message : "The page didn't answer."}`,
    );
  }

  private async showsSignedOut(): Promise<boolean> {
    const { signedOutLocator } = this.input;
    if (this.matchesSignedOut(this.currentUrl())) return true;
    return (
      signedOutLocator !== undefined &&
      (await this.shows(
        signedOutLocator,
        `for signed_out_locator "${signedOutLocator}"`,
      ))
    );
  }

  private matchesSignedOut(url: string): boolean {
    const { signedOutUrl } = this.input;
    if (signedOutUrl === undefined) return false;
    return signedOutUrl.includes('*')
      ? globMatches(signedOutUrl, url)
      : url.includes(signedOutUrl);
  }

  private async looksSignedOut(failure: BrowserStepFailure): Promise<boolean> {
    if (failure.reason === 'needs_sign_in') return true;
    if (
      failure.reason !== 'action_failed' &&
      failure.reason !== 'navigation_blocked'
    )
      return false;
    const refused = failure.url;
    if (refused !== undefined && this.isSignInAddress(refused)) return true;
    if (failure.reason === 'navigation_blocked') return false;
    if (this.tabClosed()) return false;
    return (
      this.input.service.getAuthRequest(this.browserId) !== null ||
      this.onSignInPage() ||
      this.matchesSignedOut(this.currentUrl()) ||
      (this.input.signedOutLocator !== undefined &&
        (await this.sees(this.input.signedOutLocator, SIGNED_OUT_FAILED_MS))) ||
      (await this.sees(PASSWORD_FIELD, SIGNED_OUT_QUICK_MS))
    );
  }

  private isSignInAddress(url: string, elsewhere = true): boolean {
    if (this.matchesSignedOut(url)) return true;
    if (!URL.canParse(url)) return false;
    const { hostname } = new URL(url);
    return (
      namesSignIn(url) ||
      SIGN_IN_HOST.test(hostname) ||
      (elsewhere && SIGN_IN_HOST_ELSEWHERE.test(hostname))
    );
  }

  private signInAddress(): string {
    const url = this.currentUrl();
    return this.clickedAway && this.guard.allows(url) ? url : this.visited;
  }

  private async failureOf(error: unknown): Promise<BrowserStepFailure> {
    if (this.input.signal.aborted) {
      if (!(await this.input.stoppedByDeadline())) throw error;
      const last = this.reports[this.reports.length - 1];
      return last?.status === 'unknown'
        ? this.unknownOutcome(
            last.action,
            last.type,
            'The step ran out of time.',
          )
        : new BrowserStepFailure(
            'action_failed',
            `The step ran out of time after ${this.reports.filter((report) => report.status === 'done').length} of ${this.input.actions.length} actions.`,
          );
    }
    if (!(error instanceof BrowserStepFailure)) {
      if (!this.tabClosed()) throw error;
      logMainProcessWarn("A workflow's browser tab closed early", error);
      return new BrowserStepFailure(
        'action_failed',
        `The step's tab closed after ${this.reports.filter((report) => report.status === 'done').length} of ${this.input.actions.length} actions, so the step stopped.`,
      );
    }
    if (await this.looksSignedOut(error))
      return new BrowserStepFailure(
        'needs_sign_in',
        [
          await this.input.signInNeeded(this.signInAddress()),
          error.unsure,
          this.nextRunAdvice(),
        ]
          .filter((part) => part !== undefined)
          .join(' '),
      );
    return error;
  }

  private nextRunAdvice(): string {
    const last = this.lastChange;
    if (last === null) return 'Then run the workflow again.';
    const check =
      'Check the site before you run the workflow again, so nothing happens twice.';
    return last.event === 'unknown'
      ? check
      : `Action ${last.action} (${last.type}) already ran. ${check}`;
  }

  private async unknownOutcome(
    number: number,
    type: string,
    why: string,
    blocked: BrowserStepFailure | null = null,
  ): Promise<BrowserStepFailure> {
    const seen = await this.pageNow(number);
    const unsure = `Action ${number} (${type}) may have happened, and the step didn't repeat it. ${why} ${seen}`;
    return new BrowserStepFailure(
      blocked?.reason ?? 'outcome_unknown',
      unsure,
      blocked?.url,
      unsure,
    );
  }

  private async pageNow(number: number): Promise<string> {
    const { service, actions } = this.input;
    if (this.tabClosed())
      return "The step's tab closed, so the page couldn't be read afterwards.";
    const dialog = service.getDialog(this.browserId);
    if (dialog !== null)
      return `The page is showing a dialog: ${shorten(dialog.message, DIALOG_MAX)}`;
    await delay(SETTLE_MS);
    const limit = AbortSignal.timeout(
      this.input.signal.aborted
        ? LATE_READ_BACK_TIMEOUT_MS
        : READ_BACK_TIMEOUT_MS,
    );
    const later = actions
      .slice(number)
      .find((action) => action.type === 'browser.read_elements');
    const body = await this.send(
      { type: 'browser.read_elements', locator: 'body', limit: 1 },
      false,
      limit,
    );
    const page = record(
      body.kind === 'ok' ? body.result.readElements : undefined,
    );
    const items = browserStepReadItems(page?.items);
    const excerpt = `${items[0]?.text ?? ''}${items[0]?.textTruncated ? '…' : ''}`;
    const address = this.shownAddress(page);
    this.readBack = {
      ...address,
      title: text(page?.title) ?? '',
      offset: 0,
      total: items.length,
      items,
    };
    if (later !== undefined) {
      const found = await this.send(later, false, limit);
      const read = record(
        found.kind === 'ok' ? found.result.readElements : undefined,
      );
      const readItems = browserStepReadItems(read?.items);
      if (readItems.length > 0)
        this.readBack = {
          ...this.shownAddress(read),
          title: this.readBack.title,
          ...readRange(later, read, readItems.length),
          items: readItems,
        };
    }
    return page === null
      ? "The page couldn't be read afterwards."
      : `The page at ${address.url || 'an unknown address'} now shows: ${excerpt}`;
  }
}

export function runBrowserStepPage(
  input: BrowserStepPageInput,
): Promise<PipelineHostActionResult> {
  return new BrowserStepPage(input).run();
}
