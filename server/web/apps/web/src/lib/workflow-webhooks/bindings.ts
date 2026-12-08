// ---------------------------------------------------------------------------
// Workflow webhook settings: the signed-in person's bindings, the setup that
// enables them and their tokens. Both entry points (Settings → Connections
// and a workflow's Trigger tab) use these operations through the shared
// dialog. Configuration is the person's own action: the hosted service only
// relays a reviewed configuration to the selected computer, whose core
// validates and records it. A webhook token never reaches this module.
//
// Publication is keyed and recoverable. Setup chooses a publication key
// when it opens and reuses it on every retry: the binding is created once,
// pending, with its whole configuration (fixed input values included) kept
// as an envelope; the computer records the revision idempotently for that
// key; and only then is the binding enabled, the envelope deleted and any
// queued request of a superseded revision failed with
// `binding_revision_changed`. An interrupted setup stays pending and
// finishes with the same key.
// ---------------------------------------------------------------------------

import 'server-only';
import {
  ownEntry,
  setOwnEntry,
} from '@canopy/pipeline-interop/workflow-webhook';
import {
  WORKFLOW_WEBHOOK_LIMITS,
  workflowWebhookBindingConfigSchema,
  workflowWebhookWorkflowKey,
  type WorkflowWebhookBindingConfig,
  type WorkflowWebhookInputValue,
  type WorkflowWebhookPublishResult,
} from '@canopy/protocol/workflow-webhooks';
import type {
  AccountWorkflowWebhookCatalogResult,
  AccountWorkflowWebhookPublishInput,
  AccountWorkflowWebhookPublishResult,
  AccountWorkflowWebhookTokenCreateResult,
  AccountWorkflowWebhooks,
  WorkflowWebhookBindingView,
  WorkflowWebhookComputerRefusal,
} from '@canopy/protocol/settings/account-workflow-webhooks';
import type { WebhookTokenComputer } from '@canopy/protocol/settings/account-webhook-tokens';
import type { BrowserFeatureFlagUser } from '@/lib/feature-flags/context';
import {
  deriveWebhookCallbackKey,
  hashWebhookToken,
  mintWebhookToken,
} from '@/lib/messaging-channels/webhook/token-secrets';
import { openJson, sealJson } from './crypto';
import type { WorkflowWebhookComputer } from './computer';
import type { WorkflowWebhookDeps } from './deps';
import { applyTransition, errorPatch } from './projection';
import type { BindingRecord, BindingTx } from './store';

/** A computer a binding may name, as settings resolves it. */
export interface SettingsComputer {
  readonly identityId: number;
  readonly remoteId: string;
  readonly relayDeviceId: string;
}

export interface WorkflowWebhookSettingsDeps extends WorkflowWebhookDeps {
  /** The account's computers paired for agents, with presence. */
  listComputers(userId: number): Promise<readonly WebhookTokenComputer[]>;
  /** One of the account's paired computers by remote ID, or null. */
  findComputer(
    userId: number,
    remoteId: string,
  ): Promise<SettingsComputer | null>;
  /** Seals a callback key for a new token, bound to its external ID. */
  sealCallbackKey(
    tokenExternalId: string,
    keyHex: string,
  ): {
    readonly enc: string;
    readonly keyVersion: string;
  };
}

export type SettingsUser = BrowserFeatureFlagUser & {
  readonly id: number;
  readonly isAnonymous: boolean;
};

const HEALTH_TIMEOUT_MS = 3_000;
/**
 * How long a save's claim on its binding holds against another save: past
 * any computer call, so only a save that died gives way.
 */
const PUBLICATION_CLAIM_MS = 60_000;
const RECENT_RUNS = 5;

/** The pending publication's sealed contents. */
interface PendingPublication {
  readonly publicationKey: string;
  readonly remoteId: string;
  readonly definitionRevision: string;
  readonly config: WorkflowWebhookBindingConfig;
  readonly retainedFixed: readonly string[];
  /**
   * When this save claimed the binding (ISO). A claim's age is its own,
   * never the row's, which every queue change refreshes.
   */
  readonly claimedAt?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readPending(
  deps: WorkflowWebhookDeps,
  binding: BindingRecord,
): PendingPublication | null {
  if (binding.pendingConfig === null) return null;
  try {
    const value = openJson(
      deps.codec,
      'pending-config',
      binding.externalId,
      binding.pendingConfig,
    );
    if (!isRecord(value)) return null;
    const config = workflowWebhookBindingConfigSchema.safeParse(value.config);
    if (
      !config.success ||
      typeof value.publicationKey !== 'string' ||
      typeof value.remoteId !== 'string' ||
      typeof value.definitionRevision !== 'string' ||
      !Array.isArray(value.retainedFixed)
    )
      return null;
    return {
      publicationKey: value.publicationKey,
      remoteId: value.remoteId,
      definitionRevision: value.definitionRevision,
      config: config.data,
      retainedFixed: value.retainedFixed.filter(
        (name): name is string => typeof name === 'string',
      ),
      ...(typeof value.claimedAt === 'string'
        ? { claimedAt: value.claimedAt }
        : {}),
    };
  } catch {
    return null;
  }
}

/** The view both entry points show. */
export async function bindingView(
  deps: WorkflowWebhookSettingsDeps,
  binding: BindingRecord,
  computers: readonly WebhookTokenComputer[],
): Promise<WorkflowWebhookBindingView> {
  const [tokens, runs, computer] = await Promise.all([
    deps.store.listActiveTokensForBinding(binding.id),
    deps.store.listRecentRequests(binding.id, RECENT_RUNS),
    deps.store.loadBindingComputer(binding.id),
  ]);
  const listed = computers.find(
    (each) => computer !== null && each.remoteId === computer.remoteId,
  );
  const manifest = binding.manifest;
  return {
    bindingId: binding.externalId,
    name: binding.name,
    state: binding.state,
    computer: listed ?? {
      remoteId: computer?.remoteId ?? '',
      name: computer?.name ?? 'Unnamed computer',
      online: false,
      deviceId: computer?.relayDeviceId ?? null,
    },
    workflow: {
      ref: binding.workflowRef,
      key: binding.workflowKey,
      name: binding.workflowName,
    },
    destination: {
      value: binding.destination,
      label: binding.destinationLabel,
    },
    revision: binding.revision,
    definitionRevision: binding.definitionRevision,
    currentDefinitionRevision: binding.currentDefinitionRevision,
    exposedInputs: manifest?.exposedInputs ?? {},
    fixedInputNames: manifest?.fixedInputNames ?? [],
    outputs: binding.outputs,
    queue: binding.queue,
    tokens: tokens.map((token) => ({
      tokenId: token.externalId,
      name: token.name,
      lastUsedAt: token.lastUsedAt?.toISOString() ?? null,
      createdAt: token.createdAt.toISOString(),
    })),
    recentRuns: runs.map((run) => ({
      runId: run.externalId,
      status: run.state,
      createdAt: run.createdAt.toISOString(),
      executionId: run.executionId,
      projectId: run.projectId,
      worktreeId: run.worktreeId,
    })),
    publicationError: binding.publicationError,
    publicationKey: binding.pendingPublicationKey ?? binding.creationKey,
    createdAt: binding.createdAt.toISOString(),
    updatedAt: binding.updatedAt.toISOString(),
  };
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise.catch(() => null),
    new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * Marks bindings whose workflow changed on the computer as needing review:
 * a bounded read of each online computer's binding health. A computer that
 * doesn't answer in time leaves its bindings as they were.
 */
/** How often one binding's health is asked of its computer, per instance. */
const HEALTH_REFRESH_MS = 60_000;
const healthCheckedAt = new Map<number, number>();

async function refreshHealth(
  deps: WorkflowWebhookSettingsDeps,
  bindings: readonly BindingRecord[],
): Promise<void> {
  const now = deps.now().getTime();
  if (healthCheckedAt.size > 10_000)
    for (const [id, at] of healthCheckedAt)
      if (now - at >= HEALTH_REFRESH_MS) healthCheckedAt.delete(id);
  const byComputer = new Map<number, BindingRecord[]>();
  for (const binding of bindings) {
    if (binding.state !== 'enabled' && binding.state !== 'needs_review')
      continue;
    // Settings reads come often; a binding asked about recently is skipped,
    // so a page load doesn't open a relay session to every computer.
    const checked = healthCheckedAt.get(binding.id);
    if (checked !== undefined && now - checked < HEALTH_REFRESH_MS) continue;
    healthCheckedAt.set(binding.id, now);
    const list = byComputer.get(binding.agentRemoteIdentityId) ?? [];
    list.push(binding);
    byComputer.set(binding.agentRemoteIdentityId, list);
  }
  await Promise.all(
    [...byComputer.values()].map(async (group) => {
      const first = group[0];
      if (first === undefined) return;
      const target = await deps.store.loadBindingComputer(first.id);
      if (target === null || target.relayDeviceId === null || !target.paired)
        return;
      const relayDeviceId = target.relayDeviceId;
      const health = await withTimeout(
        (async () => {
          if (!(await deps.isOnline(first.userId, relayDeviceId))) return null;
          const opened = await deps.connector.open({
            userId: first.userId,
            relayDeviceId,
            online: true,
          });
          if (!opened.ok) return null;
          try {
            return await opened.computer.health(
              group.map((binding) => binding.externalId),
            );
          } finally {
            opened.release();
          }
        })(),
        HEALTH_TIMEOUT_MS,
      );
      if (health === null) return;
      for (const entry of health.bindings) {
        const binding = group.find(
          (each) => each.externalId === entry.bindingId,
        );
        if (binding === undefined) continue;
        // The computer's revision drifting from this row's outside a save (a
        // save that was overtaken and then lost) needs the owner too.
        const drifted =
          binding.pendingPublicationKey === null &&
          entry.revision !== null &&
          binding.revision !== null &&
          entry.revision !== binding.revision;
        // A computer that reports the binding disabled while it's enabled
        // here (a disable or re-enable that didn't reach it) refuses every
        // start, so the owner reviews it.
        const changed =
          (entry.state === 'needs_review' ||
            entry.state === 'missing' ||
            entry.state === 'disabled' ||
            drifted) &&
          binding.state === 'enabled';
        // Stored only when it differs from the reviewed revision, so an
        // unchanged binding writes nothing.
        const currentDefinitionRevision =
          entry.definitionRevision === binding.definitionRevision
            ? null
            : entry.definitionRevision;
        if (
          changed ||
          currentDefinitionRevision !== binding.currentDefinitionRevision
        )
          // Under the lock, and only while the row is still the one this
          // answer was compared with: a save that landed meanwhile wins.
          await deps.store.withBinding(binding.id, async (tx) => {
            const current = await tx.binding();
            if (
              current.revision !== binding.revision ||
              current.state !== binding.state ||
              current.pendingPublicationKey !== binding.pendingPublicationKey
            )
              return;
            await tx.updateBinding({
              ...(changed ? { state: 'needs_review' as const } : {}),
              currentDefinitionRevision,
            });
          });
      }
    }),
  );
}

/** `account.webhook.workflows.read`. */
export async function readAccountWorkflowWebhooks(
  user: SettingsUser,
  input: { readonly workflowKey?: string },
  deps: WorkflowWebhookSettingsDeps,
): Promise<AccountWorkflowWebhooks> {
  const available =
    (await deps.gate.isOnFor(user)) && deps.gate.isDeploymentReady();
  if (!available) return { available: false, bindings: [], computers: [] };
  const [computers, listed] = await Promise.all([
    deps.listComputers(user.id),
    deps.store.listBindingsForUser(user.id, input.workflowKey),
  ]);
  await refreshHealth(deps, listed);
  const fresh = await deps.store.listBindingsForUser(
    user.id,
    input.workflowKey,
  );
  return {
    available: true,
    bindings: await Promise.all(
      fresh.map((binding) => bindingView(deps, binding, computers)),
    ),
    computers: [...computers],
  };
}

async function openFor(
  deps: WorkflowWebhookSettingsDeps,
  userId: number,
  computer: SettingsComputer,
): Promise<
  | {
      readonly ok: true;
      readonly computer: WorkflowWebhookComputer;
      readonly release: () => void;
    }
  | { readonly ok: false; readonly reason: WorkflowWebhookComputerRefusal }
> {
  const online = await deps.isOnline(userId, computer.relayDeviceId);
  if (!online) return { ok: false, reason: 'computer_offline' };
  return deps.connector.open({
    userId,
    relayDeviceId: computer.relayDeviceId,
    online,
  });
}

/** `account.webhook.workflows.catalog.read`. */
export async function readWorkflowWebhookCatalog(
  user: SettingsUser,
  remoteId: string,
  deps: WorkflowWebhookSettingsDeps,
): Promise<AccountWorkflowWebhookCatalogResult> {
  if (!(await deps.gate.isOnFor(user)) || !deps.gate.isDeploymentReady())
    return { ok: false, reason: 'not_available' };
  const computer = await deps.findComputer(user.id, remoteId);
  if (computer === null) return { ok: false, reason: 'computer_not_paired' };
  const opened = await openFor(deps, user.id, computer);
  if (!opened.ok) return { ok: false, reason: opened.reason };
  try {
    return { ok: true, catalog: await opened.computer.catalog() };
  } catch {
    return { ok: false, reason: 'computer_unreachable' };
  } finally {
    opened.release();
  }
}

function refused(
  reason: Extract<AccountWorkflowWebhookPublishResult, { ok: false }>['reason'],
  message: string,
  bindingId: string | null,
): AccountWorkflowWebhookPublishResult {
  return { ok: false, reason, message, bindingId };
}

const COMPUTER_REFUSAL_TEXT: Readonly<
  Record<WorkflowWebhookComputerRefusal, string>
> = {
  computer_not_paired: "That computer isn't set up for agents.",
  computer_offline:
    'That computer is offline. Open the app on it, then finish setup.',
  computer_unsupported:
    'That computer needs an app update before it can run workflow webhooks.',
  computer_unreachable: "Couldn't reach that computer. Try again.",
  not_available: "Workflow webhooks aren't available for this account.",
};

/** Fails queued requests of any other revision, inside the binding's lock. */
async function failSupersededQueued(
  tx: BindingTx,
  deps: WorkflowWebhookDeps,
  binding: BindingRecord,
  revision: string,
  code: 'binding_revision_changed' | 'binding_disabled',
  message: string,
): Promise<number> {
  let failed = 0;
  const t = { codec: deps.codec, newId: deps.newId, now: deps.now() };
  for (const request of await tx.queued(10_000)) {
    if (
      code === 'binding_revision_changed' &&
      request.bindingRevision === revision
    )
      continue;
    const result = await applyTransition(
      tx,
      binding.externalId,
      request,
      { to: 'failed', patch: errorPatch(code, message) },
      t,
    );
    if (result.applied) failed += 1;
  }
  return failed;
}

/**
 * Whether another save's claim on this binding still holds: taken less than
 * {@link PUBLICATION_CLAIM_MS} ago, by its own timestamp. A claim without
 * one, or whose envelope can't be read, has given way.
 */
function claimHeld(
  deps: WorkflowWebhookDeps,
  binding: BindingRecord,
  now: Date,
): boolean {
  const pending = readPending(deps, binding);
  if (
    pending === null ||
    pending.publicationKey !== binding.pendingPublicationKey ||
    pending.claimedAt === undefined
  )
    return false;
  const at = Date.parse(pending.claimedAt);
  return Number.isFinite(at) && now.getTime() - at < PUBLICATION_CLAIM_MS;
}

/** `account.webhook.workflows.publish`. */
export async function publishWorkflowWebhook(
  user: SettingsUser,
  input: AccountWorkflowWebhookPublishInput,
  deps: WorkflowWebhookSettingsDeps,
): Promise<AccountWorkflowWebhookPublishResult> {
  if (!(await deps.gate.isOnFor(user)) || !deps.gate.isDeploymentReady())
    return refused('not_available', COMPUTER_REFUSAL_TEXT.not_available, null);
  const computer = await deps.findComputer(user.id, input.remoteId);
  if (computer === null)
    return refused(
      'computer_not_paired',
      COMPUTER_REFUSAL_TEXT.computer_not_paired,
      input.bindingId ?? null,
    );
  const key = workflowWebhookWorkflowKey(input.config.workflow);
  let binding: BindingRecord | null;
  if (input.bindingId !== undefined) {
    binding = await deps.store.loadBindingByExternalId(input.bindingId);
    if (
      binding === null ||
      binding.userId !== user.id ||
      binding.agentRemoteIdentityId !== computer.identityId
    )
      return refused(
        'binding_not_found',
        "This binding doesn't exist or belongs to another computer.",
        null,
      );
  } else {
    binding = await deps.store.findBindingByCreationKey(
      user.id,
      input.publicationKey,
    );
    if (binding === null) {
      const externalId = deps.newId();
      binding = await deps.store.createBinding(
        {
          externalId,
          userId: user.id,
          agentRemoteIdentityId: computer.identityId,
          creationKey: input.publicationKey,
          pendingPublicationKey: input.publicationKey,
          name: input.config.name,
          workflowKey: key,
          workflowRef: input.config.workflow,
          destination: input.config.destination,
          outputs: input.config.outputs,
          queue: input.config.queue,
          pendingConfig: sealJson(deps.codec, 'pending-config', externalId, {
            publicationKey: input.publicationKey,
            remoteId: input.remoteId,
            definitionRevision: input.definitionRevision,
            config: input.config,
            retainedFixed: input.retainedFixed,
            claimedAt: deps.now().toISOString(),
          } satisfies PendingPublication),
        },
        WORKFLOW_WEBHOOK_LIMITS.bindingsPerAccountMax,
      );
      if (binding === null)
        return refused(
          'too_many_bindings',
          `An account can have at most ${WORKFLOW_WEBHOOK_LIMITS.bindingsPerAccountMax} workflow webhooks that aren't disabled.`,
          null,
        );
    } else if (binding.agentRemoteIdentityId !== computer.identityId) {
      return refused(
        'binding_not_found',
        'This setup belongs to another computer.',
        binding.externalId,
      );
    }
  }
  // A replayed publication that already completed answers as it did,
  // unless the binding was disabled since: that says so instead.
  if (
    binding.pendingPublicationKey === null &&
    binding.creationKey === input.publicationKey &&
    binding.revision !== null &&
    input.bindingId === undefined
  ) {
    if (binding.state === 'disabled')
      return refused(
        'binding_disabled',
        'This binding was turned off after it was set up. Save it again to turn it back on.',
        binding.externalId,
      );
    return {
      ok: true,
      binding: await bindingView(
        deps,
        binding,
        await deps.listComputers(user.id),
      ),
    };
  }

  // Fixed values the computer has never recorded come from the pending
  // envelope: a pending binding's retry names them instead of resending.
  const pending = readPending(deps, binding);
  const fixed: Record<string, WorkflowWebhookInputValue> = {
    ...input.config.inputs.fixed,
  };
  let retainedFixed = [...input.retainedFixed];
  if (
    pending !== null &&
    pending.publicationKey === input.publicationKey &&
    binding.revision === null
  ) {
    for (const name of retainedFixed) {
      const value = ownEntry(pending.config.inputs.fixed, name);
      if (value !== undefined) setOwnEntry(fixed, name, value);
    }
    retainedFixed = [];
  }
  const config: WorkflowWebhookBindingConfig = {
    ...input.config,
    inputs: { ...input.config.inputs, fixed },
  };
  // One save at a time per binding, claimed under its lock: a second save
  // while one is reaching the computer is refused, so the two can't land
  // there in one order and here in the other. A claim older than any
  // computer call (a save that died) gives way.
  const claimedAt = deps.now();
  const pendingConfig = sealJson(
    deps.codec,
    'pending-config',
    binding.externalId,
    {
      publicationKey: input.publicationKey,
      remoteId: input.remoteId,
      definitionRevision: input.definitionRevision,
      config,
      retainedFixed,
      claimedAt: claimedAt.toISOString(),
    } satisfies PendingPublication,
  );
  const claim = await deps.store.withBinding(binding.id, async (tx) => {
    const current = await tx.binding();
    if (
      current.pendingPublicationKey !== null &&
      current.pendingPublicationKey !== input.publicationKey &&
      current.revision !== null &&
      claimHeld(deps, current, claimedAt)
    )
      return null;
    if (
      input.bindingId === undefined &&
      current.pendingPublicationKey === input.publicationKey
    )
      return current;
    return tx.updateBinding({
      pendingPublicationKey: input.publicationKey,
      pendingConfig,
    });
  });
  if (claim === null)
    return refused(
      'publication_in_progress',
      'Another change to this binding is saving. Try again in a minute.',
      binding.externalId,
    );
  binding = claim;

  const claimed = binding;
  // A failed save records why, and an enabled binding's save lets go of its
  // claim (a pending setup keeps it: its retry reads the pending values).
  const failSave = (publicationError: string): Promise<unknown> =>
    deps.store.withBinding(claimed.id, async (tx) => {
      const current = await tx.binding();
      if (current.pendingPublicationKey !== input.publicationKey) return;
      await tx.updateBinding({
        publicationError,
        ...(current.revision === null
          ? {}
          : { pendingPublicationKey: null, pendingConfig: null }),
      });
    });
  const opened = await openFor(deps, user.id, computer);
  if (!opened.ok) {
    await failSave(COMPUTER_REFUSAL_TEXT[opened.reason]);
    return refused(
      opened.reason,
      COMPUTER_REFUSAL_TEXT[opened.reason],
      binding.externalId,
    );
  }
  let result: WorkflowWebhookPublishResult | null;
  try {
    result = await opened.computer.publish({
      schemaVersion: 1,
      bindingId: binding.externalId,
      publicationKey: input.publicationKey,
      definitionRevision: input.definitionRevision,
      config,
      retainedFixed,
    });
  } catch {
    result = null;
  } finally {
    opened.release();
  }
  if (result === null) {
    await failSave(COMPUTER_REFUSAL_TEXT.computer_unreachable);
    return refused(
      'computer_unreachable',
      COMPUTER_REFUSAL_TEXT.computer_unreachable,
      binding.externalId,
    );
  }
  if (!result.ok) {
    await failSave(result.message.slice(0, 500));
    return refused(result.reason, result.message, binding.externalId);
  }
  const recorded = result;
  const enabled = await deps.store.withBinding(binding.id, async (tx) => {
    const current = await tx.binding();
    // Disable is the owner's off switch: one that landed while this change
    // was saving (it clears the pending publication) wins. Another save
    // that took over a stale claim wins too.
    if (current.pendingPublicationKey !== input.publicationKey)
      return current.state === 'disabled'
        ? ('disabled' as const)
        : ('superseded' as const);
    // Turning a disabled binding back on starts it with no tokens: one
    // disabled because a token leaked never brings that token back.
    if (current.state === 'disabled') await tx.revokeTokens(deps.now());
    const next = await tx.updateBinding({
      state: 'enabled',
      name: config.name,
      workflowKey: key,
      workflowRef: config.workflow,
      workflowName: recorded.display.workflowName,
      destination: config.destination,
      destinationLabel: recorded.display.destination,
      revision: recorded.revision,
      definitionRevision: recorded.definitionRevision,
      currentDefinitionRevision: null,
      manifest: recorded.manifest,
      outputs: config.outputs,
      queue: config.queue,
      pendingConfig: null,
      pendingPublicationKey: null,
      publicationError: null,
    });
    if (current.revision !== null && current.revision !== recorded.revision)
      await failSupersededQueued(
        tx,
        deps,
        next,
        recorded.revision,
        'binding_revision_changed',
        'The binding was updated to a new revision before this request started.',
      );
    return next;
  });
  if (enabled === 'disabled') {
    // The computer recorded this revision as enabled; turn it off again.
    await disableOnComputer(deps, user.id, binding);
    return refused(
      'binding_disabled',
      'The binding was turned off while this change was saving, so it stays off. Save again to turn it back on.',
      binding.externalId,
    );
  }
  if (enabled === 'superseded')
    return refused(
      'publication_superseded',
      'A later change replaced this one. Review the binding again.',
      binding.externalId,
    );
  deps.log?.('workflow_webhook.published', {
    bindingId: enabled.externalId,
    revision: recorded.revision,
  });
  await deps.wake(enabled.externalId).catch(() => undefined);
  return {
    ok: true,
    binding: await bindingView(
      deps,
      enabled,
      await deps.listComputers(user.id),
    ),
  };
}

/**
 * `account.webhook.workflows.disable`: new requests are refused and queued
 * ones never start. A run already executing continues under the app's own
 * workflow controls. The computer is told too, best effort; the hosted
 * state alone already stops every new start.
 */
export async function disableWorkflowWebhook(
  user: SettingsUser,
  bindingExternalId: string,
  deps: WorkflowWebhookSettingsDeps,
): Promise<WorkflowWebhookBindingView | null> {
  const binding = await deps.store.loadBindingByExternalId(bindingExternalId);
  if (binding === null || binding.userId !== user.id) return null;
  const disabled = await deps.store.withBinding(binding.id, async (tx) => {
    // Clearing the pending publication stops a save in flight from turning
    // the binding back on when it finishes.
    const next = await tx.updateBinding({
      state: 'disabled',
      pendingPublicationKey: null,
    });
    await failSupersededQueued(
      tx,
      deps,
      next,
      next.revision ?? '',
      'binding_disabled',
      'The binding was disabled before this request started.',
    );
    return next;
  });
  await disableOnComputer(deps, user.id, binding);
  return bindingView(deps, disabled, await deps.listComputers(user.id));
}

/** Tells the binding's computer to stop it, best effort and bounded. */
export async function disableOnComputer(
  deps: Pick<WorkflowWebhookDeps, 'store' | 'isOnline' | 'connector'>,
  userId: number,
  binding: BindingRecord,
): Promise<void> {
  const computer = await deps.store.loadBindingComputer(binding.id);
  if (computer === null || computer.relayDeviceId === null || !computer.paired)
    return;
  const relayDeviceId = computer.relayDeviceId;
  await withTimeout(
    (async () => {
      if (!(await deps.isOnline(userId, relayDeviceId))) return;
      const opened = await deps.connector.open({
        userId,
        relayDeviceId,
        online: true,
      });
      if (!opened.ok) return;
      try {
        await opened.computer.disable(binding.externalId);
      } finally {
        opened.release();
      }
    })(),
    HEALTH_TIMEOUT_MS,
  );
}

/** `account.webhook.workflows.tokens.create`. */
export async function createWorkflowWebhookToken(
  user: SettingsUser,
  input: { readonly bindingId: string; readonly name: string },
  deps: WorkflowWebhookSettingsDeps,
): Promise<AccountWorkflowWebhookTokenCreateResult> {
  const binding = await deps.store.loadBindingByExternalId(input.bindingId);
  if (binding === null || binding.userId !== user.id)
    return { ok: false, reason: 'binding_not_found' };
  if (binding.state !== 'enabled')
    return { ok: false, reason: 'binding_not_enabled' };
  const secret = mintWebhookToken();
  const externalId = deps.newId();
  const created = await deps.store.createWorkflowToken(
    {
      externalId,
      userId: user.id,
      bindingId: binding.id,
      agentRemoteIdentityId: binding.agentRemoteIdentityId,
      name: input.name.trim(),
      tokenHash: hashWebhookToken(secret),
      callbackKey: deps.sealCallbackKey(
        externalId,
        deriveWebhookCallbackKey(secret),
      ),
    },
    WORKFLOW_WEBHOOK_LIMITS.tokensPerBindingMax,
  );
  if (created === 'too_many') return { ok: false, reason: 'too_many_tokens' };
  if (created === 'not_enabled')
    return { ok: false, reason: 'binding_not_enabled' };
  return {
    ok: true,
    token: {
      tokenId: created.externalId,
      name: created.name,
      lastUsedAt: created.lastUsedAt?.toISOString() ?? null,
      createdAt: created.createdAt.toISOString(),
    },
    secret,
  };
}
