import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import {
  EMPTY_CLAUDE_MOD_PANE_ROSTER,
  parseClaudeModComposerRequest,
  parseClaudeModPaneRoster,
  parseClaudeModSitePush,
  parseClaudeModSurfacePush,
  validateExtensionUiTree,
  type ClaudeModComposerAnswer,
  type ClaudeModComposerRequest,
  type ClaudeModSurfaceRelayedUpdate,
  type ClaudeModPaneRoster,
  type ClaudeModSurfaceCommand,
  type ClaudeModSurfaceCommandArgs,
  type ClaudeModSurfaceUpdate,
} from '@canopy/protocol/extension-ui';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { claudeRuntimeHostPort } from '@canopy/core-runtime/node/agent/providers/claude';
import { validateId } from '@canopy/core-runtime/node/identifiers';
import { agentHostHooks } from '@canopy/core-runtime/node/agent/host-hooks';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';

export interface ClaudeModSurfaceChat {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export interface ClaudeModSurfacePushPayload {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly push: ClaudeModSurfaceUpdate;
}

export type ClaudeModSurfaceRequest = (
  request: Record<string, unknown>,
) => Promise<unknown>;

type ClaudeModUiAnswer = (
  request: Record<string, unknown>,
  options: { readonly signal: AbortSignal },
) => Promise<Record<string, unknown>>;

export interface ClaudeModUiHost {
  readonly copy: ClaudeModUiAnswer;
  readonly promptRead: ClaudeModUiAnswer;
  readonly promptFill: ClaudeModUiAnswer;
  readonly readSelection: ClaudeModUiAnswer;
}

export type ClaudeModSetUiHost = (host: ClaudeModUiHost | undefined) => void;

export interface ClaudeModComposerClient {
  readonly id: string;
  readonly send: (
    chat: ClaudeModSurfaceChat,
    push: Extract<
      ClaudeModSurfaceRelayedUpdate,
      { kind: 'composer-request' | 'composer-withdraw' }
    >,
  ) => boolean;
}

const COMPOSER_ANSWERS = [
  'ui_copy',
  'ui_prompt_read',
  'ui_prompt_fill',
  'ui_read_selection',
] as const;
const COMPOSER_ANSWER_MS = 3000;
const CLIENT_FALLBACK_MS = 2000;
const FALLBACK_ANSWER_MS = 2500;
const CLIENT_DEADLINE_MS = 1000;
const COMPOSER_DEADLINE_MS = 2000;
const READ_NOTICE_MS = 60_000;
const PRESS_IDS_KEPT = 32;

const EARLY_PUSH_LIMIT = 50;
const MAX_UNANSWERED_REQUESTS = 256;
const CLIENT_ID = 'canopy-desktop';
const VIEWPORT = { columns: 100, rows: 40, isFullscreen: true } as const;
const PANE_BODY_COLUMNS = 80;
export const CLAUDE_MOD_BAND_INSTANCE = 'above-prompt';
const RENDER_DELAY_MS = 16;
const SITE_SEPARATOR = '\u0000';

const bridges = new Map<string, ClaudeModSurfaceBridge>();

function chatKey(chat: ClaudeModSurfaceChat): string {
  return [chat.projectId, chat.worktreeId, chat.chatId].join(SITE_SEPARATOR);
}

interface ComposerUser {
  readonly client: ClaudeModComposerClient;
  readonly answererId: string;
}

const composerUsers = new Map<string, ComposerUser>();
const COMPOSER_USERS_KEPT = 256;

function claudeModFlagsOn(): boolean {
  const host = claudeRuntimeHostPort();
  return (
    host.isFeatureFlagEnabled(
      CLIENT_FEATURE_FLAGS.canopyDesktopClaudeModSurface.key,
    ) &&
    host.isFeatureFlagEnabled(
      CLIENT_FEATURE_FLAGS.canopyDesktopClaudeModAdmission.key,
    )
  );
}

function useComposer(
  chat: ClaudeModSurfaceChat,
  inUse: boolean,
  answererId: string,
  client: ClaudeModComposerClient | undefined,
): void {
  if (!claudeModFlagsOn()) return;
  const key = chatKey(chat);
  const current = composerUsers.get(key);
  if (inUse) {
    composerUsers.delete(key);
    if (client === undefined) return;
    composerUsers.set(key, { client, answererId });
    for (const old of composerUsers.keys()) {
      if (composerUsers.size <= COMPOSER_USERS_KEPT) break;
      composerUsers.delete(old);
    }
  } else if (
    client !== undefined &&
    current?.client.id === client.id &&
    current.answererId === answererId
  ) {
    composerUsers.delete(key);
  }
}

export function claudeModSurfaceBridgeFor(
  chat: ClaudeModSurfaceChat,
): ClaudeModSurfaceBridge | undefined {
  return bridges.get(chatKey(chat));
}

export async function runClaudeModSurfaceCommand(
  args: ClaudeModSurfaceCommandArgs,
  client?: ClaudeModComposerClient,
): Promise<void> {
  const { command, ...chat } = args;
  validateId(chat.projectId, 'project id');
  validateId(chat.worktreeId, 'worktree id');
  validateId(chat.chatId, 'chat id');
  if (command.kind === 'composer-use') {
    useComposer(chat, command.inUse, command.answererId, client);
    return;
  }
  const bridge = claudeModSurfaceBridgeFor(chat);
  await (client === undefined
    ? bridge?.command(command)
    : bridge?.command(command, client));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export class ClaudeModSurfaceBridge {
  private readonly publish = AsyncLocalStorage.bind(
    (payload: ClaudeModSurfacePushPayload): void =>
      agentHostHooks().publishClaudeModSurfacePush(payload),
  );

  private attached = false;
  private early: ClaudeModSurfaceUpdate[] | null = [];
  private surface = false;
  private roster: ClaudeModPaneRoster = EMPTY_CLAUDE_MOD_PANE_ROSTER;
  private readonly unhooked = new Set<string>();
  private readonly dirty = new Set<string>();
  private renderTimer: ReturnType<typeof setTimeout> | null = null;
  private unanswered = new Set<symbol>();
  private closing = new Set<string>();
  private generation = 0;
  private readonly revisions = new Map<string, number>();
  private initialized = false;
  private readonly contentRows = new Map<string, number>();
  private readonly reports = new Map<string, number>();
  private readonly statuses = new Map<string, string>();
  private readonly trees = new Map<
    string,
    Extract<ClaudeModSurfaceUpdate, { kind: 'tree' }>
  >();
  private readonly paneCells = new Map<
    string,
    { readonly columns: number; readonly rows: number }
  >();
  private readonly asks = new Map<
    string,
    {
      readonly kind: ClaudeModComposerRequest['kind'];
      readonly askedId: () => string | null;
      readonly finish: (answer: ClaudeModComposerAnswer | null) => void;
    }
  >();
  private readonly pressPlugins = new Map<string, string>();
  private lastReadNotice = Number.NEGATIVE_INFINITY;
  private hostInstalled = false;

  constructor(
    private readonly chat: ClaudeModSurfaceChat,
    private readonly admissionOn: boolean,
    private readonly request?: ClaudeModSurfaceRequest,
    private readonly setUiHost?: ClaudeModSetUiHost,
    readonly lastUserMessageId?: () => string | undefined,
  ) {
    bridges.get(chatKey(chat))?.close();
    bridges.set(chatKey(chat), this);
  }

  init(message: Record<string, unknown>): void {
    if (this.initialized) return;
    this.initialized = true;
    const { capabilities } = message;
    this.attached =
      this.admissionOn &&
      Array.isArray(capabilities) &&
      capabilities.includes('ui_surface_v1') &&
      claudeRuntimeHostPort().isFeatureFlagEnabled(
        CLIENT_FEATURE_FLAGS.canopyDesktopClaudeModSurface.key,
      );
    const early = this.early ?? [];
    this.early = null;
    if (!this.attached) return;
    for (const push of early) this.send(push);
    if (this.request) void this.attach();
  }

  receive(message: Record<string, unknown>): void {
    if (this.early === null && !this.attached) return;
    if (message.subtype === 'ui_panes') {
      if (this.surface) this.setRoster(parseClaudeModPaneRoster(message));
      return;
    }
    if (message.subtype === 'ui_invalidate') {
      if (this.surface) this.invalidate(message.instances);
      return;
    }
    if (message.subtype === 'ui_scroll' || message.subtype === 'ui_focus') {
      const update = this.surface
        ? parseClaudeModSitePush(message, CLIENT_ID)
        : null;
      if (update !== null) this.send(update);
      return;
    }
    const push = parseClaudeModSurfacePush(message);
    if (push === null) return;
    if (this.early === null) this.send(push);
    else if (this.early.length < EARLY_PUSH_LIMIT) this.early.push(push);
  }

  async command(
    command: ClaudeModSurfaceCommand,
    client?: ClaudeModComposerClient,
  ): Promise<void> {
    if (command.kind === 'composer-answer') {
      const ask = this.asks.get(command.requestId);
      if (
        ask?.kind === command.answer.kind &&
        ask.askedId() === (client?.id ?? null)
      ) {
        ask.finish(command.answer);
      }
      return;
    }
    if (command.kind === 'composer-use') {
      useComposer(this.chat, command.inUse, command.answererId, client);
      return;
    }
    if (command.kind === 'pane-resize') {
      this.resizePane(command.paneId, command.columns, command.rows);
      return;
    }
    if (command.kind === 'resend') {
      this.resend();
      return;
    }
    if (!this.surface) return;
    if (this.isFull() && !this.isFirstClose(command)) {
      throw new CanopyOperationError({
        kind: 'resource_exhausted',
        message: `This chat already has ${MAX_UNANSWERED_REQUESTS} unanswered Mod requests.`,
        details: { maxUnansweredRequests: MAX_UNANSWERED_REQUESTS },
        retry: { kind: 'never' },
      });
    }
    const target = { surface: 'desktop', client_id: CLIENT_ID };
    switch (command.kind) {
      case 'press': {
        const pressId = randomUUID();
        this.pressPlugins.set(pressId, command.press.plugin);
        for (const old of this.pressPlugins.keys()) {
          if (this.pressPlugins.size <= PRESS_IDS_KEPT) break;
          this.pressPlugins.delete(old);
        }
        await this.call(false, {
          subtype: 'ui_press',
          ...command.press,
          key: command.key,
          ...(command.href === undefined ? {} : { href: command.href }),
          press_id: pressId,
          ...target,
        });
        return;
      }
      case 'input':
        await this.call(false, {
          subtype: 'ui_input',
          ...command.press,
          kind: command.event,
          value: command.value,
          key: command.key,
          ...target,
        });
        return;
      case 'select':
        await this.call(false, {
          subtype: 'ui_select',
          ...command.press,
          value: command.value,
          key: command.key,
          ...target,
        });
        return;
      case 'pane-show':
        await this.call(false, {
          subtype: 'ui_pane_show',
          id: command.paneId,
          ...target,
        });
        return;
      case 'pane-focus':
        await this.call(false, {
          subtype: 'ui_pane_focus',
          id: command.paneId,
          ...target,
        });
        return;
      case 'pane-close': {
        const { closing } = this;
        closing.add(command.paneId);
        await this.call(false, {
          subtype: 'ui_close',
          id: command.paneId,
          client_id: CLIENT_ID,
        });
        closing.delete(command.paneId);
        return;
      }
      case 'scroll': {
        const key = [
          command.site === 'pane' ? 'Pane' : 'AbovePrompt',
          command.instanceId,
        ].join(SITE_SEPARATOR);
        this.contentRows.set(key, command.contentRows);
        const isLatest = this.report(`scroll${SITE_SEPARATOR}${key}`);
        const answer = await this.call(false, {
          subtype: 'ui_scroll',
          component: command.site === 'pane' ? 'Pane' : 'AbovePrompt',
          instance_id: command.instanceId,
          offset: command.offset,
          by: command.by,
          body_rows: command.bodyRows,
          content_rows: command.contentRows,
          ...target,
        });
        if (
          answer !== null &&
          isLatest() &&
          typeof answer.offset === 'number' &&
          (answer.offset !== command.offset || answer.follow_end === true)
        ) {
          this.send({
            kind: 'scroll',
            site: command.site,
            instanceId: command.instanceId,
            offset: answer.offset,
            followEnd: answer.follow_end === true,
          });
        }
        return;
      }
      case 'focus': {
        const isLatest = this.report(
          [
            'focus',
            command.site === 'pane' ? 'Pane' : 'AbovePrompt',
            command.instanceId,
          ].join(SITE_SEPARATOR),
        );
        const answer = await this.call(false, {
          subtype: 'ui_focus',
          component: command.site === 'pane' ? 'Pane' : 'AbovePrompt',
          instance_id: command.instanceId,
          is_held: command.isHeld,
          ...(command.isHeld ? { element: command.element } : {}),
          ...target,
        });
        const element = isRecord(answer?.element) ? answer.element : null;
        if (
          element !== null &&
          isLatest() &&
          typeof element.plugin === 'string' &&
          typeof element.key === 'string' &&
          (element.plugin !== command.element?.plugin ||
            element.key !== command.element.key)
        ) {
          this.send({
            kind: 'focus',
            site: command.site,
            instanceId: command.instanceId,
            element: { plugin: element.plugin, key: element.key },
          });
        }
        return;
      }
    }
  }

  private report(key: string): () => boolean {
    const sent = (this.reports.get(key) ?? 0) + 1;
    this.reports.set(key, sent);
    return (): boolean => this.reports.get(key) === sent;
  }

  restart(): void {
    this.fallBack();
    this.unanswered = new Set();
    this.closing = new Set();
    this.initialized = false;
  }

  private isFull(): boolean {
    return this.unanswered.size >= MAX_UNANSWERED_REQUESTS;
  }

  private isFirstClose(command: ClaudeModSurfaceCommand): boolean {
    return (
      command.kind === 'pane-close' &&
      !this.closing.has(command.paneId) &&
      this.roster.panes.some((pane) => pane.id === command.paneId)
    );
  }

  private askComposer(
    request: ClaudeModComposerRequest,
    signal: AbortSignal,
  ): Promise<ClaudeModComposerAnswer | null> {
    if (!this.surface || signal.aborted) return Promise.resolve(null);
    const requestId = randomUUID();
    const key = chatKey(this.chat);
    const user =
      request.kind === 'fill' || request.kind === 'copy'
        ? null
        : (composerUsers.get(key) ?? null);
    return new Promise((resolve) => {
      let asked: ClaudeModComposerClient | null = null;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const withdraw = (): void => {
        if (asked === null) {
          this.send({ kind: 'composer-withdraw', requestId });
        } else {
          asked.send(this.chat, { kind: 'composer-withdraw', requestId });
        }
      };
      const finish = (answer: ClaudeModComposerAnswer | null): void => {
        clearTimeout(timer);
        signal.removeEventListener('abort', abandon);
        this.asks.delete(requestId);
        if (answer === null) withdraw();
        resolve(answer);
      };
      const abandon = (): void => finish(null);
      const askWindows = (answerMs: number): void => {
        clearTimeout(timer);
        asked = null;
        timer = setTimeout(abandon, answerMs);
        this.send({
          kind: 'composer-request',
          requestId,
          request,
          expiresAt: Date.now() + COMPOSER_DEADLINE_MS,
        });
      };
      signal.addEventListener('abort', abandon, { once: true });
      this.asks.set(requestId, {
        kind: request.kind,
        askedId: () => asked?.id ?? null,
        finish,
      });
      const reached =
        user !== null &&
        user.client.send(this.chat, {
          kind: 'composer-request',
          requestId,
          request,
          expiresInMs: CLIENT_DEADLINE_MS,
          answererId: user.answererId,
        });
      if (user === null || !reached) {
        askWindows(COMPOSER_ANSWER_MS);
        return;
      }
      asked = user.client;
      timer = setTimeout(() => {
        withdraw();
        if (composerUsers.get(key) === user) composerUsers.delete(key);
        askWindows(FALLBACK_ANSWER_MS);
      }, CLIENT_FALLBACK_MS);
    });
  }

  private readonly uiHost: ClaudeModUiHost = {
    promptRead: async (_request, { signal }) => {
      const answer = await this.askComposer({ kind: 'read' }, signal);
      if (answer?.kind !== 'read') return { text: '', cursor: 0 };
      const now = Date.now();
      if (now - this.lastReadNotice >= READ_NOTICE_MS) {
        this.lastReadNotice = now;
        this.send({ kind: 'composer-activity', action: 'read', plugin: null });
      }
      return { text: answer.text, cursor: answer.cursor };
    },
    promptFill: async (request, { signal }) => {
      const fill = parseClaudeModComposerRequest({
        ...request,
        subtype: 'ui_prompt_fill',
      });
      const answer =
        fill === null ? null : await this.askComposer(fill, signal);
      const filled = answer?.kind === 'fill' && answer.filled;
      if (filled) {
        const { answers_press: pressId } = request;
        this.send({
          kind: 'composer-activity',
          action: 'fill',
          plugin:
            typeof pressId === 'string'
              ? (this.pressPlugins.get(pressId) ?? null)
              : null,
        });
      }
      return { filled };
    },
    copy: async (request, { signal }) => {
      const copy = parseClaudeModComposerRequest({
        ...request,
        subtype: 'ui_copy',
      });
      const answer =
        copy === null ? null : await this.askComposer(copy, signal);
      const copied = answer?.kind === 'copy' && answer.copied;
      if (copied && copy?.kind === 'copy') {
        this.send({
          kind: 'composer-activity',
          action: 'copy',
          plugin: copy.plugin,
        });
      }
      return { copied };
    },
    readSelection: async (_request, { signal }) => {
      const answer = await this.askComposer({ kind: 'selection' }, signal);
      return answer?.kind === 'selection' && answer.text
        ? { text: answer.text }
        : {};
    },
  };

  close(): void {
    if (bridges.get(chatKey(this.chat)) === this) {
      bridges.delete(chatKey(this.chat));
    }
    this.fallBack();
    this.attached = false;
    if (this.hostInstalled) {
      this.hostInstalled = false;
      this.setUiHost?.(undefined);
    }
  }

  private async attach(): Promise<void> {
    const { generation } = this;
    if (this.setUiHost) {
      this.setUiHost(this.uiHost);
      this.hostInstalled = true;
    }
    const attached = await this.call(true, {
      subtype: 'ui_attach',
      surface: 'desktop',
      client_id: CLIENT_ID,
      viewport: VIEWPORT,
      answers: this.setUiHost ? COMPOSER_ANSWERS : [],
    });
    if (attached === null || generation !== this.generation) return;
    this.surface = true;
    const roster = await this.call(true, {
      subtype: 'ui_panes',
      client_id: CLIENT_ID,
    });
    if (roster === null || generation !== this.generation) return;
    this.setRoster(parseClaudeModPaneRoster(roster));
    this.markDirty(['AbovePrompt', CLAUDE_MOD_BAND_INSTANCE]);
  }

  private async call(
    fallBack: boolean,
    request: Record<string, unknown>,
  ): Promise<Record<string, unknown> | null> {
    if (!this.request) return null;
    const { generation, unanswered } = this;
    const slot = Symbol();
    unanswered.add(slot);
    try {
      const envelope = await this.request(request);
      return isRecord(envelope) && isRecord(envelope.response)
        ? envelope.response
        : {};
    } catch {
      if (fallBack && generation === this.generation) this.fallBack();
      return null;
    } finally {
      unanswered.delete(slot);
      this.markDirty();
    }
  }

  private resend(): void {
    if (!this.attached) return;
    for (const [plugin, text] of this.statuses) {
      this.send({ kind: 'status', plugin, text });
    }
    if (!this.surface) return;
    this.send({ kind: 'panes', roster: this.roster });
    for (const push of [...this.trees.values()]) {
      this.send(push);
    }
  }

  private fallBack(): void {
    this.generation += 1;
    for (const { finish } of [...this.asks.values()]) finish(null);
    if (!this.surface) return;
    this.surface = false;
    if (this.renderTimer !== null) clearTimeout(this.renderTimer);
    this.renderTimer = null;
    this.dirty.clear();
    this.unhooked.clear();
    this.revisions.clear();
    this.send({
      kind: 'tree',
      site: 'band',
      instanceId: CLAUDE_MOD_BAND_INSTANCE,
      tree: null,
    });
    this.roster = EMPTY_CLAUDE_MOD_PANE_ROSTER;
    this.send({ kind: 'panes', roster: this.roster, reset: true });
    this.trees.clear();
  }

  private setRoster(roster: ClaudeModPaneRoster): void {
    const open = new Set(this.roster.panes.map((pane) => pane.id));
    this.roster = roster;
    this.send({ kind: 'panes', roster });
    for (const pane of roster.panes) {
      if (!open.has(pane.id)) this.markDirty(['Pane', pane.id]);
    }
  }

  private resizePane(paneId: string, columns: number, rows: number): void {
    const before = this.paneCells.get(paneId);
    if (before?.columns === columns && before.rows === rows) return;
    this.paneCells.set(paneId, { columns, rows });
    if (this.roster.panes.some((pane) => pane.id === paneId)) {
      this.markDirty(['Pane', paneId]);
    }
  }

  private invalidate(instances: unknown): void {
    if (instances === undefined) {
      this.unhooked.clear();
      this.markDirty(['AbovePrompt', CLAUDE_MOD_BAND_INSTANCE]);
      for (const pane of this.roster.panes) this.markDirty(['Pane', pane.id]);
      return;
    }
    for (const instance of Array.isArray(instances) ? instances : []) {
      if (!isRecord(instance)) continue;
      const { surface, component, instance_id: instanceId } = instance;
      if (surface !== undefined && surface !== 'desktop') continue;
      if (
        (component === 'Pane' || component === 'AbovePrompt') &&
        typeof instanceId === 'string'
      ) {
        this.unhooked.delete([component, instanceId].join(SITE_SEPARATOR));
        this.markDirty([component, instanceId]);
      }
    }
  }

  private markDirty(site?: ['Pane' | 'AbovePrompt', string]): void {
    if (!this.surface) return;
    if (site) this.dirty.add(site.join(SITE_SEPARATOR));
    if (this.dirty.size === 0) return;
    this.renderTimer ??= setTimeout(() => {
      this.renderTimer = null;
      for (const key of [...this.dirty]) {
        if (this.isFull()) return;
        this.dirty.delete(key);
        void this.render(key);
      }
    }, RENDER_DELAY_MS);
  }

  private async render(key: string): Promise<void> {
    if (!this.surface || this.unhooked.has(key)) return;
    const [component, instanceId] = key.split(SITE_SEPARATOR);
    const pane = this.roster.panes.find((open) => open.id === instanceId);
    if (component === 'Pane' && pane === undefined) return;
    const size = pane === undefined ? undefined : this.paneCells.get(pane.id);
    const { generation } = this;
    const revision = (this.revisions.get(key) ?? 0) + 1;
    this.revisions.set(key, revision);
    const response = await this.call(true, {
      subtype: 'ui_render',
      surface: 'desktop',
      client_id: CLIENT_ID,
      component,
      instance_id: instanceId,
      props:
        pane === undefined
          ? {}
          : {
              title: pane.title,
              isFocused: this.roster.focusedId === pane.id,
              bodyColumns: size?.columns ?? PANE_BODY_COLUMNS,
              placement: 'dock',
            },
      viewport: size === undefined ? VIEWPORT : { ...size, isFullscreen: true },
      ...(this.contentRows.has(key)
        ? { content_rows: this.contentRows.get(key) }
        : {}),
    });
    if (
      response === null ||
      generation !== this.generation ||
      revision !== this.revisions.get(key)
    ) {
      return;
    }
    if (response.hooked === false) this.unhooked.add(key);
    const cliTree = response.tree ?? null;
    this.send({
      kind: 'tree',
      site: component === 'Pane' ? 'pane' : 'band',
      instanceId,
      tree: cliTree === null ? null : validateExtensionUiTree(cliTree).tree,
    });
  }

  private send(push: ClaudeModSurfaceUpdate): void {
    if (push.kind === 'status') {
      if (push.text === null) this.statuses.delete(push.plugin);
      else this.statuses.set(push.plugin, push.text);
    } else if (push.kind === 'tree') {
      this.trees.set([push.site, push.instanceId].join(SITE_SEPARATOR), push);
    } else if (push.kind === 'panes') {
      const open = new Set(push.roster.panes.map((pane) => pane.id));
      for (const [key, tree] of this.trees) {
        if (tree.site === 'pane' && !open.has(tree.instanceId)) {
          this.trees.delete(key);
        }
      }
    }
    const payload: ClaudeModSurfacePushPayload = { ...this.chat, push };
    this.publish(payload);
  }
}
