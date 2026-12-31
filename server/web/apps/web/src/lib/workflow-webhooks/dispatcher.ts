import 'server-only';
import {
  type WorkflowWebhookComputerStatus,
  type WorkflowWebhookInputValue,
  type WorkflowWebhookPauseReason,
  type WorkflowWebhookRunErrorCode,
  type WorkflowWebhookRunState,
  type WorkflowWebhookStartResult,
} from '@canopy/protocol/workflow-webhooks';
import { flagUserOfToken } from './gate';
import type { WorkflowWebhookComputer } from './computer';
import { openNamedValues, sealJson } from './crypto';
import type { WorkflowWebhookDeps } from './deps';
import { applyTransition, errorPatch } from './projection';
import type {
  BindingRecord,
  BindingTx,
  RequestPatch,
  RequestRecord,
} from './store';

export const WORKFLOW_WEBHOOK_POLL_MS = 5_000;
export const WORKFLOW_WEBHOOK_PAUSED_POLL_MS = 15_000;
export const WORKFLOW_WEBHOOK_CALL_LEASE_MS = 60_000;
export const WORKFLOW_WEBHOOK_MAX_START_ATTEMPTS = 120;
const QUEUE_SCAN = 200;
export const WORKFLOW_WEBHOOK_BINDINGS_PER_PASS = 25;
export const WORKFLOW_WEBHOOK_PASS_CONCURRENCY = 4;
const ACTIONS_PER_BINDING = 3;
const NEEDS_SIGN_IN_MESSAGE =
  "A site this workflow uses is logged out in the computer's browser. Someone needs to log in there before a new run can work. Earlier actions in this run may already have gone through, so check the site before you send a new request.";

type TokenVerdict = 'ok' | 'revoked' | 'unavailable' | 'deferred';

type Action =
  | { readonly kind: 'none' }
  | { readonly kind: 'start'; readonly request: RequestRecord }
  | { readonly kind: 'status'; readonly request: RequestRecord };

export interface BindingPassResult {
  readonly bindingId: number;
  readonly started: number;
  readonly settled: number;
}

function refusalCode(
  reason: Extract<WorkflowWebhookStartResult, { ok: false }>['reason'],
): WorkflowWebhookRunErrorCode {
  switch (reason) {
    case 'binding_missing':
      return 'binding_missing';
    case 'binding_disabled':
      return 'binding_disabled';
    case 'binding_revision_changed':
      return 'binding_revision_changed';
    case 'binding_needs_review':
      return 'binding_needs_review';
    case 'inputs_rejected':
      return 'inputs_rejected';
    case 'target_unavailable':
      return 'target_unavailable';
    case 'not_available':
      return 'not_available';
    case 'binding_busy':
    case 'start_refused':
      return 'start_refused';
  }
}

function stateOf(
  status: Extract<WorkflowWebhookComputerStatus, { state: 'admitted' }>,
): {
  readonly state: WorkflowWebhookRunState;
  readonly pauseReasons: readonly WorkflowWebhookPauseReason[];
} {
  switch (status.execution) {
    case 'pending':
    case 'running':
      return { state: 'running', pauseReasons: [] };
    case 'paused':
      if (status.pauseReasons.includes('approval'))
        return { state: 'needs_approval', pauseReasons: status.pauseReasons };
      if (status.pauseReasons.includes('input'))
        return {
          state: 'waiting_for_input',
          pauseReasons: status.pauseReasons,
        };
      return { state: 'running', pauseReasons: status.pauseReasons };
    case 'success':
      return { state: 'succeeded', pauseReasons: [] };
    case 'failure':
      return { state: 'failed', pauseReasons: [] };
    case 'cancelled':
      return { state: 'cancelled', pauseReasons: [] };
    case 'starting':
      return { state: 'reconciling', pauseReasons: [] };
    case 'missing':
      return { state: 'failed', pauseReasons: [] };
  }
}

export class WorkflowWebhookDispatcher {
  constructor(private readonly deps: WorkflowWebhookDeps) {}

  async runPass(): Promise<readonly BindingPassResult[]> {
    let ids: readonly number[];
    try {
      ids = await this.deps.store.bindingsWithWork(
        this.deps.now(),
        WORKFLOW_WEBHOOK_BINDINGS_PER_PASS,
      );
    } catch (error) {
      this.deps.log?.('workflow_webhook.sweep_failed', {
        errorName: error instanceof Error ? error.name : 'unknown',
      });
      return [];
    }
    const results: BindingPassResult[] = [];
    const pending = [...ids];
    const lane = async (): Promise<void> => {
      for (let id = pending.shift(); id !== undefined; id = pending.shift()) {
        try {
          results.push(await this.runBinding(id));
        } catch (error) {
          this.deps.log?.('workflow_webhook.binding_pass_failed', {
            bindingId: id,
            errorName: error instanceof Error ? error.name : 'unknown',
          });
        }
      }
    };
    await Promise.all(
      Array.from(
        { length: Math.min(WORKFLOW_WEBHOOK_PASS_CONCURRENCY, ids.length) },
        lane,
      ),
    );
    return results;
  }

  async runBinding(bindingId: number): Promise<BindingPassResult> {
    let started = 0;
    let settled = 0;
    for (let round = 0; round < ACTIONS_PER_BINDING; round += 1) {
      const binding = await this.deps.store.loadBindingById(bindingId);
      if (binding === null) break;
      const tokens = await this.queuedTokenVerdicts(bindingId);
      const computer = await this.openComputer(binding);
      let action: Action;
      try {
        action = await this.deps.store.withBinding(bindingId, (tx) =>
          this.decide(tx, computer.kind, tokens),
        );
      } catch (error) {
        computer.release();
        throw error;
      }
      if (action.kind === 'none') {
        computer.release();
        break;
      }
      try {
        if (computer.kind !== 'open') {
          await this.deps.store.withBinding(bindingId, (tx) =>
            this.unreachable(tx, action.request),
          );
          break;
        }
        const outcome =
          action.kind === 'start'
            ? await this.start(binding, computer.computer, action.request)
            : await this.observe(binding, computer.computer, action.request);
        if (action.kind === 'start') started += 1;
        if (outcome === 'settled') settled += 1;
        else break;
      } finally {
        computer.release();
      }
    }
    return { bindingId, started, settled };
  }

  private async openComputer(binding: BindingRecord): Promise<
    | {
        readonly kind: 'open';
        readonly computer: WorkflowWebhookComputer;
        release(): void;
      }
    | {
        readonly kind: 'offline' | 'unsupported' | 'unreachable';
        release(): void;
      }
  > {
    const none = (): void => undefined;
    const target = await this.deps.store.loadBindingComputer(binding.id);
    if (target === null || target.relayDeviceId === null || !target.paired)
      return { kind: 'unreachable', release: none };
    const online = await this.deps.isOnline(
      binding.userId,
      target.relayDeviceId,
    );
    if (!online) return { kind: 'offline', release: none };
    const opened = await this.deps.connector.open({
      userId: binding.userId,
      relayDeviceId: target.relayDeviceId,
      online,
    });
    if (opened.ok)
      return {
        kind: 'open',
        computer: opened.computer,
        release: opened.release,
      };
    return {
      kind:
        opened.reason === 'computer_unsupported'
          ? 'unsupported'
          : opened.reason === 'computer_offline'
            ? 'offline'
            : 'unreachable',
      release: none,
    };
  }

  private transitionDeps(): {
    readonly codec: WorkflowWebhookDeps['codec'];
    readonly newId: () => string;
    readonly now: Date;
  } {
    return {
      codec: this.deps.codec,
      newId: this.deps.newId,
      now: this.deps.now(),
    };
  }

  private async admissionRefusal(
    binding: BindingRecord,
    request: RequestRecord,
    tokens: Map<number, Promise<TokenVerdict>>,
  ): Promise<
    { code: WorkflowWebhookRunErrorCode; message: string } | 'deferred' | null
  > {
    if (binding.state === 'disabled')
      return {
        code: 'binding_disabled',
        message: 'The binding was disabled before this request started.',
      };
    if (binding.state === 'needs_review')
      return {
        code: 'binding_needs_review',
        message: 'The workflow changed and its binding needs review.',
      };
    if (binding.revision !== request.bindingRevision)
      return {
        code: 'binding_revision_changed',
        message:
          'The binding was updated to a new revision before this request started.',
      };
    let verdict = tokens.get(request.tokenId);
    if (verdict === undefined) {
      verdict = this.tokenVerdict(request.tokenId);
      tokens.set(request.tokenId, verdict);
    }
    switch (await verdict) {
      case 'revoked':
        return {
          code: 'token_revoked',
          message: 'The token that sent this request was revoked.',
        };
      case 'unavailable':
        return {
          code: 'not_available',
          message: "Workflow webhooks aren't available for this account.",
        };
      case 'deferred':
        return 'deferred';
      case 'ok':
        return null;
    }
  }

  private async queuedTokenVerdicts(
    bindingId: number,
  ): Promise<Map<number, Promise<TokenVerdict>>> {
    const queued = await this.deps.store.withBinding(bindingId, (tx) =>
      tx.queued(QUEUE_SCAN),
    );
    const verdicts = new Map<number, Promise<TokenVerdict>>();
    for (const request of queued)
      if (!verdicts.has(request.tokenId))
        verdicts.set(request.tokenId, this.tokenVerdict(request.tokenId));
    await Promise.all(verdicts.values());
    return verdicts;
  }

  private async tokenVerdict(tokenId: number): Promise<TokenVerdict> {
    const token = await this.deps.store.loadTokenById(tokenId);
    if (token === null || token.revokedAt !== null) return 'revoked';
    if (
      token.user.status !== 'ACTIVE' ||
      token.user.isAnonymous ||
      token.user.isServiceAccount ||
      !this.deps.gate.isDeploymentReady()
    )
      return 'unavailable';
    switch (await this.deps.gate.flagState(flagUserOfToken(token))) {
      case 'on':
        return 'ok';
      case 'off':
        return 'unavailable';
      case 'unknown':
        return 'deferred';
    }
  }

  private async decide(
    tx: BindingTx,
    computer: 'open' | 'offline' | 'unsupported' | 'unreachable',
    tokens: Map<number, Promise<TokenVerdict>>,
  ): Promise<Action> {
    const t = this.transitionDeps();
    let binding = await tx.binding();
    const queued: RequestRecord[] = [];
    for (const request of await tx.queued(QUEUE_SCAN)) {
      if (request.deadlineAt.getTime() <= t.now.getTime()) {
        await applyTransition(
          tx,
          binding.externalId,
          request,
          {
            to: 'expired',
            patch: errorPatch(
              'queue_deadline',
              "The request didn't start before its queue deadline. No workflow was started.",
            ),
          },
          t,
        );
        continue;
      }
      queued.push(request);
    }
    const live: RequestRecord[] = [];
    for (const request of queued) {
      if (!tokens.has(request.tokenId)) break;
      const refusal = await this.admissionRefusal(binding, request, tokens);
      if (refusal === 'deferred') break;
      if (refusal !== null) {
        await applyTransition(
          tx,
          binding.externalId,
          request,
          { to: 'failed', patch: errorPatch(refusal.code, refusal.message) },
          t,
        );
        continue;
      }
      live.push(request);
    }
    binding = await tx.binding();
    if (binding.activeRequestId !== null) {
      const active = await tx.request(binding.activeRequestId);
      if (active === null || !isSlotState(active.state)) {
        await tx.updateBinding({ activeRequestId: null });
      } else {
        for (const waiting of live)
          if (waiting.queueReason !== 'busy')
            await tx.updateRequest(waiting.id, { queueReason: 'busy' });
        if (
          active.nextPollAt !== null &&
          active.nextPollAt.getTime() > t.now.getTime()
        )
          return { kind: 'none' };
        const unconfirmed = isUnconfirmedStart(active.state);
        if (
          !unconfirmed ||
          active.startAttempts < WORKFLOW_WEBHOOK_MAX_START_ATTEMPTS
        ) {
          const leased = await tx.updateRequest(active.id, {
            nextPollAt: new Date(
              t.now.getTime() + WORKFLOW_WEBHOOK_CALL_LEASE_MS,
            ),
          });
          return { kind: 'status', request: leased };
        }
        await applyTransition(
          tx,
          binding.externalId,
          active,
          {
            to: 'failed',
            patch: errorPatch(
              'computer_unavailable',
              "The computer didn't confirm this run's start in time. Check the computer: the workflow may have started there.",
            ),
          },
          t,
        );
        this.deps.log?.('workflow_webhook.start_unconfirmed', {
          bindingId: binding.externalId,
          runId: active.externalId,
        });
        binding = await tx.binding();
      }
    }
    const head = live[0];
    if (head === undefined) return { kind: 'none' };
    if (computer === 'unsupported') {
      await applyTransition(
        tx,
        binding.externalId,
        head,
        {
          to: 'failed',
          patch: errorPatch(
            'computer_unsupported',
            "The binding's computer needs an app update before it can run workflow webhooks.",
          ),
        },
        t,
      );
      return { kind: 'none' };
    }
    if (computer !== 'open') {
      for (const waiting of live)
        if (waiting.queueReason !== 'offline')
          await tx.updateRequest(waiting.id, { queueReason: 'offline' });
      await tx.updateRequest(head.id, { nextPollAt: t.now });
      return { kind: 'none' };
    }
    const claimed = await applyTransition(
      tx,
      binding.externalId,
      head,
      {
        to: 'starting',
        patch: {
          startAttempts: head.startAttempts + 1,
          nextPollAt: new Date(
            t.now.getTime() + WORKFLOW_WEBHOOK_CALL_LEASE_MS,
          ),
        },
      },
      t,
    );
    if (!claimed.applied) return { kind: 'none' };
    await tx.updateBinding({ activeRequestId: head.id });
    for (const waiting of live.slice(1))
      if (waiting.queueReason !== 'busy')
        await tx.updateRequest(waiting.id, { queueReason: 'busy' });
    return { kind: 'start', request: claimed.request };
  }

  private async unreachable(
    tx: BindingTx,
    request: RequestRecord,
    reached = false,
  ): Promise<void> {
    const current = await tx.request(request.id);
    if (current === null) return;
    const t = this.transitionDeps();
    const counted =
      reached && isUnconfirmedStart(current.state)
        ? { startAttempts: current.startAttempts + 1 }
        : {};
    if (current.state === 'starting') {
      await applyTransition(
        tx,
        (await tx.binding()).externalId,
        current,
        {
          to: 'reconciling',
          patch: {
            ...counted,
            nextPollAt: new Date(t.now.getTime() + WORKFLOW_WEBHOOK_POLL_MS),
          },
        },
        t,
      );
      return;
    }
    await tx.updateRequest(current.id, {
      ...counted,
      nextPollAt: new Date(t.now.getTime() + WORKFLOW_WEBHOOK_POLL_MS),
    });
  }

  private inputsOf(
    request: RequestRecord,
  ): Record<string, WorkflowWebhookInputValue> {
    if (request.inputs === null) return {};
    return openNamedValues(
      this.deps.codec,
      'inputs',
      request.externalId,
      request.inputs,
    );
  }

  private async start(
    binding: BindingRecord,
    computer: WorkflowWebhookComputer,
    request: RequestRecord,
    admitted = false,
  ): Promise<'settled' | 'active'> {
    let inputs: Record<string, WorkflowWebhookInputValue>;
    try {
      inputs = this.inputsOf(request);
    } catch (error) {
      this.deps.log?.('workflow_webhook.inputs_unreadable', {
        runId: request.externalId,
        errorName: error instanceof Error ? error.name : 'unknown',
      });
      return this.deps.store.withBinding<'settled'>(binding.id, async (tx) => {
        const current = await tx.request(request.id);
        if (current === null) return 'settled';
        await applyTransition(
          tx,
          (await tx.binding()).externalId,
          current,
          {
            to: 'failed',
            patch: errorPatch(
              'start_refused',
              admitted
                ? "This request's inputs couldn't be read to send its start again. Check the computer: the workflow may have started there."
                : "This request's inputs couldn't be read. No workflow was started.",
            ),
          },
          this.transitionDeps(),
        );
        return 'settled';
      });
    }
    let result: WorkflowWebhookStartResult | null;
    try {
      result = await computer.start({
        schemaVersion: 1,
        bindingId: binding.externalId,
        revision: request.bindingRevision,
        runId: request.externalId,
        inputs,
        bindingName: binding.name,
      });
    } catch {
      result = null;
    }
    return this.deps.store.withBinding(binding.id, async (tx) => {
      const current = await tx.request(request.id);
      if (current === null) return 'settled';
      const t = this.transitionDeps();
      const ext = (await tx.binding()).externalId;
      if (result === null) {
        const patch: RequestPatch = {
          nextPollAt: new Date(t.now.getTime() + WORKFLOW_WEBHOOK_POLL_MS),
          ...(current.state === 'reconciling' && !admitted
            ? { startAttempts: current.startAttempts + 1 }
            : {}),
        };
        if (current.state === 'reconciling')
          await tx.updateRequest(current.id, patch);
        else
          await applyTransition(
            tx,
            ext,
            current,
            { to: 'reconciling', patch },
            t,
          );
        this.deps.log?.('workflow_webhook.reconciling', {
          bindingId: ext,
          runId: current.externalId,
        });
        return 'active';
      }
      if (result.ok) {
        await applyTransition(
          tx,
          ext,
          current,
          {
            to: 'running',
            patch: {
              executionId: result.executionId,
              executionStatus: 'running',
              projectId: result.projectId,
              worktreeId: result.worktreeId,
              startedAt: current.startedAt ?? t.now,
              nextPollAt: new Date(t.now.getTime() + WORKFLOW_WEBHOOK_POLL_MS),
            },
          },
          t,
        );
        return 'active';
      }
      if (result.reason === 'binding_busy') {
        if (!admitted && current.deadlineAt.getTime() <= t.now.getTime()) {
          await applyTransition(
            tx,
            ext,
            current,
            {
              to: 'expired',
              patch: errorPatch(
                'queue_deadline',
                "The computer was still running an earlier request when this one's queue deadline passed. No workflow was started.",
              ),
            },
            t,
          );
          return 'settled';
        }
        const patch: RequestPatch = {
          nextPollAt: new Date(
            t.now.getTime() + WORKFLOW_WEBHOOK_PAUSED_POLL_MS,
          ),
        };
        if (current.state === 'reconciling')
          await tx.updateRequest(current.id, patch);
        else
          await applyTransition(
            tx,
            ext,
            current,
            { to: 'reconciling', patch },
            t,
          );
        return 'active';
      }
      if (
        result.reason === 'binding_needs_review' ||
        result.reason === 'binding_revision_changed' ||
        result.reason === 'binding_missing' ||
        result.reason === 'binding_disabled'
      ) {
        const latest = await tx.binding();
        if (latest.state === 'enabled')
          await tx.updateBinding({ state: 'needs_review' });
      }
      await applyTransition(
        tx,
        ext,
        current,
        {
          to: 'failed',
          patch: errorPatch(refusalCode(result.reason), result.message),
        },
        t,
      );
      this.deps.log?.('workflow_webhook.start_refused', {
        bindingId: ext,
        runId: current.externalId,
        reason: result.reason,
      });
      return 'settled';
    });
  }

  private async resend(
    binding: BindingRecord,
    computer: WorkflowWebhookComputer,
    request: RequestRecord,
    computerState: 'not_admitted' | 'unfinished',
  ): Promise<'settled' | 'active'> {
    const tokens = new Map([
      [request.tokenId, this.tokenVerdict(request.tokenId)],
    ]);
    await Promise.all(tokens.values());
    const verdict = await this.deps.store.withBinding(
      binding.id,
      async (tx) => {
        const current = await tx.request(request.id);
        if (current === null || !isUnconfirmedStart(current.state))
          return 'settled' as const;
        const latest = await tx.binding();
        if (computerState === 'unfinished') {
          const counted = await tx.updateRequest(current.id, {
            startAttempts: current.startAttempts + 1,
          });
          return { binding: latest, request: counted };
        }
        const refusal = await this.admissionRefusal(latest, current, tokens);
        if (refusal === null) return { binding: latest, request: current };
        if (refusal === 'deferred') {
          if (current.deadlineAt.getTime() <= this.deps.now().getTime()) {
            await applyTransition(
              tx,
              latest.externalId,
              current,
              {
                to: 'expired',
                patch: errorPatch(
                  'queue_deadline',
                  "Workflow webhooks couldn't be confirmed for this account before the request's queue deadline. No workflow was started.",
                ),
              },
              this.transitionDeps(),
            );
            return 'settled' as const;
          }
          await tx.updateRequest(current.id, {
            nextPollAt: new Date(
              this.deps.now().getTime() + WORKFLOW_WEBHOOK_POLL_MS,
            ),
          });
          return 'active' as const;
        }
        await applyTransition(
          tx,
          latest.externalId,
          current,
          { to: 'failed', patch: errorPatch(refusal.code, refusal.message) },
          this.transitionDeps(),
        );
        return 'settled' as const;
      },
    );
    if (verdict === 'settled' || verdict === 'active') return verdict;
    return this.start(
      verdict.binding,
      computer,
      verdict.request,
      computerState === 'unfinished',
    );
  }

  private async observe(
    binding: BindingRecord,
    computer: WorkflowWebhookComputer,
    request: RequestRecord,
  ): Promise<'settled' | 'active'> {
    let status: WorkflowWebhookComputerStatus | null;
    try {
      status = await computer.status({
        bindingId: binding.externalId,
        runId: request.externalId,
      });
    } catch {
      status = null;
    }
    if (
      status !== null &&
      isUnconfirmedStart(request.state) &&
      (status.state === 'not_admitted' || status.execution === 'starting')
    )
      return this.resend(
        binding,
        computer,
        request,
        status.state === 'not_admitted' ? 'not_admitted' : 'unfinished',
      );
    return this.deps.store.withBinding(binding.id, async (tx) => {
      const current = await tx.request(request.id);
      if (current === null) return 'settled';
      const t = this.transitionDeps();
      const ext = (await tx.binding()).externalId;
      if (status === null) {
        await this.unreachable(tx, current, true);
        return 'active';
      }
      if (status.state === 'not_admitted') {
        await applyTransition(
          tx,
          ext,
          current,
          {
            to: 'failed',
            patch: errorPatch(
              'execution_missing',
              "The computer has no record of this run's execution.",
            ),
          },
          t,
        );
        return 'settled';
      }
      if (
        status.execution === 'starting' ||
        (status.execution !== 'missing' &&
          status.execution !== 'success' &&
          status.execution !== 'failure' &&
          status.execution !== 'cancelled' &&
          current.executionRevision !== null &&
          status.revision < current.executionRevision)
      ) {
        await tx.updateRequest(current.id, {
          nextPollAt: new Date(t.now.getTime() + WORKFLOW_WEBHOOK_POLL_MS),
        });
        return 'active';
      }
      const projected = stateOf(status);
      const base: RequestPatch = {
        executionId: status.executionId,
        executionStatus:
          status.execution === 'missing'
            ? current.executionStatus
            : status.execution,
        executionRevision: status.revision,
        projectId: status.projectId,
        worktreeId: status.worktreeId,
        pauseReasons: projected.pauseReasons,
        startedAt: current.startedAt ?? t.now,
        nextPollAt: new Date(
          t.now.getTime() +
            (projected.state === 'needs_approval' ||
            projected.state === 'waiting_for_input'
              ? WORKFLOW_WEBHOOK_PAUSED_POLL_MS
              : WORKFLOW_WEBHOOK_POLL_MS),
        ),
      };
      if (status.execution === 'success') {
        const outputs = status.outputs ?? { ok: true as const, values: {} };
        if (outputs.ok) {
          await applyTransition(
            tx,
            ext,
            current,
            {
              to: 'succeeded',
              patch: {
                ...base,
                outputsState: 'exported',
                outputs: sealJson(
                  this.deps.codec,
                  'outputs',
                  current.externalId,
                  outputs.values,
                ),
              },
              outputs: outputs.values,
            },
            t,
          );
        } else {
          await applyTransition(
            tx,
            ext,
            current,
            {
              to: 'failed',
              patch: {
                ...base,
                outputsState: 'failed',
                ...errorPatch(outputs.error.code, outputs.error.message),
              },
            },
            t,
          );
        }
        return 'settled';
      }
      if (status.execution === 'failure' || status.execution === 'missing') {
        await applyTransition(
          tx,
          ext,
          current,
          {
            to: 'failed',
            patch: {
              ...base,
              ...(status.execution === 'missing'
                ? errorPatch(
                    'execution_missing',
                    "The run's execution is no longer on the computer.",
                  )
                : status.failureReason === 'needs_sign_in'
                  ? errorPatch('needs_sign_in', NEEDS_SIGN_IN_MESSAGE)
                  : errorPatch(
                      'workflow_failed',
                      status.error ?? 'The workflow failed.',
                    )),
            },
          },
          t,
        );
        return 'settled';
      }
      if (status.execution === 'cancelled') {
        await applyTransition(
          tx,
          ext,
          current,
          {
            to: 'cancelled',
            patch: {
              ...base,
              ...errorPatch(
                'workflow_cancelled',
                'The workflow was cancelled.',
              ),
            },
          },
          t,
        );
        return 'settled';
      }
      if (projected.state === current.state) {
        await tx.updateRequest(current.id, base);
        return 'active';
      }
      await applyTransition(
        tx,
        ext,
        current,
        { to: projected.state, patch: base },
        t,
      );
      return 'active';
    });
  }
}

function isUnconfirmedStart(state: WorkflowWebhookRunState): boolean {
  return state === 'starting' || state === 'reconciling';
}

function isSlotState(state: WorkflowWebhookRunState): boolean {
  return (
    state === 'starting' ||
    state === 'running' ||
    state === 'needs_approval' ||
    state === 'waiting_for_input' ||
    state === 'reconciling'
  );
}
