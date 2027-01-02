import { randomUUID } from 'node:crypto';
import {
  CanopyOperationError,
  defineRuntimeModule,
  isDesktopPeerCaller,
  type CanopyDispatcherInstructionHandlerMap,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  AGENT_SECRET_HOST_GRANT,
  CORE_AGENT_SECRET_GUARD_SCHEDULES_REVISION,
  CORE_AGENT_SECRET_INSTRUCTION_DEFINITIONS as definitions,
  type CanopySchemaOutput,
} from '@canopy/protocol/canopy-core';
import type { DaemonSecretGuard } from './agent-secret-guard';

const ASK_USER_TIMEOUT_MS = 59 * 60_000;
const RESERVATION_MS = 60_000;
const MAX_WAITS = 1024;
const MAX_LAUNCHES = 1024;
const LAUNCH_TTL_MS = 24 * 60 * 60_000;

type Handlers = CanopyDispatcherInstructionHandlerMap<typeof definitions>;
type Open = CanopySchemaOutput<
  (typeof definitions)['core.agent.secretRequest.open']['params']
>;
type Binding = CanopySchemaOutput<
  (typeof definitions)['core.agent.secretRequest.close']['params']
>;
type Outcome = CanopySchemaOutput<
  (typeof definitions)['core.agent.secretRequest.commit']['result']
>;
type Owner = {
  principal: string;
  client: string;
  authority: string;
  lease: string;
};
type Delivery = {
  ticket: string;
  timer: NodeJS.Timeout;
  taken: boolean;
  outcome: Outcome;
  expires: number;
};
type Entry = {
  owner: Owner;
  scope: Open['scope'];
  timer?: NodeJS.Timeout;
} & (
  | { kind: 'launch' }
  | { kind: 'wait'; request: Open; expires: number; delivery?: Delivery }
);

function refuse(): never {
  throw new CanopyOperationError({
    kind: 'permission_denied',
    message: 'Secret request refused.',
    retry: { kind: 'never' },
  });
}
function invalid(): never {
  throw new CanopyOperationError({
    kind: 'invalid_argument',
    message: 'Invalid secret selection.',
    retry: { kind: 'never' },
  });
}
function owner({ caller, lease, signal }: CanopyHandlerContext): Owner {
  if (
    signal.aborted ||
    !lease?.leaseId ||
    !isDesktopPeerCaller(caller) ||
    caller.interfaceKind !== 'desktop' ||
    !caller.grants.includes(AGENT_SECRET_HOST_GRANT)
  )
    refuse();
  return {
    principal: caller.principalId,
    client: caller.clientInstanceId,
    authority: caller.authorityId,
    lease: lease.leaseId,
  };
}
function matches(
  entry: Entry,
  binding: Binding,
  context: CanopyHandlerContext,
): boolean {
  const who = owner(context);
  const scope = binding.scope;
  return (
    entry.owner.lease === who.lease &&
    entry.owner.client === who.client &&
    entry.owner.authority === who.authority &&
    entry.owner.principal === who.principal &&
    entry.scope.projectId === scope.projectId &&
    entry.scope.worktreeId === scope.worktreeId &&
    entry.scope.chatId === scope.chatId
  );
}

export function createAgentSecretBroker(
  now: () => number = Date.now,
  guard?: Pick<DaemonSecretGuard, 'sync' | 'leaseEnded'>,
  noneSaved: () => Promise<boolean> = () => Promise.resolve(false),
): {
  module: RuntimeModule;
  handlers: Handlers;
  leaseEnded: (id: string) => void;
} {
  const entries = new Map<string, Entry>();
  function drop(handle: string): void {
    const entry = entries.get(handle);
    if (!entry) return;
    clearTimeout(entry.timer);
    if (entry.kind === 'wait') clearTimeout(entry.delivery?.timer);
    entries.delete(handle);
  }
  function count(kind: Entry['kind']): number {
    let total = 0;
    for (const entry of entries.values()) if (entry.kind === kind) total += 1;
    return total;
  }
  function register(entry: Entry): { handle: string } {
    if (count(entry.kind) >= (entry.kind === 'wait' ? MAX_WAITS : MAX_LAUNCHES))
      throw new CanopyOperationError({
        kind: 'resource_exhausted',
        message: 'Too many secret requests.',
        retry: { kind: 'never' },
      });
    const handle = randomUUID();
    entries.set(handle, entry);
    entry.timer = setTimeout(
      () => drop(handle),
      entry.kind === 'wait' ? ASK_USER_TIMEOUT_MS : LAUNCH_TTL_MS,
    ).unref();
    return { handle };
  }
  function expireDelivery(handle: string, entry: Entry): void {
    if (entry.kind !== 'wait' || !entry.delivery) return;
    if (entry.delivery.taken) {
      drop(handle);
      return;
    }
    clearTimeout(entry.delivery.timer);
    delete entry.delivery;
  }
  function lookup(binding: Binding, context: CanopyHandlerContext): Entry {
    const entry = entries.get(binding.handle);
    if (!entry || !matches(entry, binding, context)) refuse();
    if (entry.kind === 'wait') {
      const current = now();
      if (current >= entry.expires) {
        drop(binding.handle);
        refuse();
      }
      if (entry.delivery && current >= entry.delivery.expires) {
        expireDelivery(binding.handle, entry);
        if (!entries.has(binding.handle)) refuse();
      }
    }
    return entry;
  }
  function delivery(
    binding: Binding & { ticket: string },
    context: CanopyHandlerContext,
  ): { request: Open; staged: Delivery } {
    const entry = lookup(binding, context);
    if (
      entry.kind !== 'wait' ||
      !entry.delivery ||
      entry.delivery.ticket !== binding.ticket
    )
      refuse();
    return { request: entry.request, staged: entry.delivery };
  }
  const handlers: Handlers = {
    'core.agent.secretRequest.open': (request, context) =>
      register({
        owner: owner(context),
        kind: 'wait',
        scope: request.scope,
        request,
        expires: now() + ASK_USER_TIMEOUT_MS,
      }),
    'core.agent.secretRequest.submit': (params, context) => {
      const entry = lookup(params, context);
      if (entry.kind !== 'wait' || entry.delivery?.taken) refuse();
      const { fields } = entry.request;
      const { entered, useHeld, held } = params;
      const requested = new Set(fields.map((field) => field.name));
      if (
        entered.some((key) => !requested.has(key)) ||
        useHeld.some((key) => !requested.has(key) || entered.includes(key))
      )
        invalid();
      const outcome: Outcome = {
        action: 'provide',
        secrets: fields.map((field): Outcome['secrets'][number] => {
          const { name } = field;
          if (entered.includes(name))
            return { name, state: 'provided', source: 'entered' };
          if (useHeld.includes(name)) {
            if (!field.held || !held.includes(name)) invalid();
            return { name, state: 'provided', source: 'chat' };
          }
          if (field.required) invalid();
          return { name, state: 'skipped' };
        }),
      };
      const ticket = randomUUID();
      const handle = params.handle;
      clearTimeout(entry.delivery?.timer);
      entry.delivery = {
        ticket,
        taken: false,
        outcome,
        expires: now() + RESERVATION_MS,
        timer: setTimeout(
          () => expireDelivery(handle, entry),
          RESERVATION_MS,
        ).unref(),
      };
      return { ticket };
    },
    'core.agent.secretRequest.take': (params, context) => {
      const { request, staged } = delivery(params, context);
      if (staged.taken) refuse();
      staged.taken = true;
      return { sessionOnly: request.sessionOnly };
    },
    'core.agent.secretRequest.commit': (params, context) => {
      const { staged } = delivery(params, context);
      if (!staged.taken) refuse();
      drop(params.handle);
      return staged.outcome;
    },
    'core.agent.secretRequest.decline': (params, context) => {
      const entry = lookup(params, context);
      if (entry.kind !== 'wait' || entry.delivery?.taken) refuse();
      drop(params.handle);
      return {
        action: 'decline',
        secrets: entry.request.fields.map(({ name }) => ({
          name,
          state: 'skipped' as const,
        })),
      };
    },
    'core.agent.secretRequest.close': (params, context) => {
      lookup(params, context);
      drop(params.handle);
      return {};
    },
    'core.agent.managedSecrets.attach': ({ scope }, context) => {
      const session = owner(context);
      for (const [handle, entry] of entries) {
        if (
          entry.kind === 'launch' &&
          matches(entry, { scope, handle }, context)
        )
          drop(handle);
      }
      return register({ owner: session, kind: 'launch', scope });
    },
    'core.agent.managedSecrets.restart': (params, context) => {
      if (lookup(params, context).kind !== 'launch') refuse();
      drop(params.handle);
      return { restart: true };
    },
    'core.agent.secretGuard.sync': async (params, context) => {
      owner(context);
      if (!guard) refuse();
      const readable =
        params.readable || (await noneSaved().catch(() => false));
      guard.sync({ ...params, readable }, owner(context).lease);
      return {};
    },
  };
  return {
    handlers,
    module: defineRuntimeModule({
      name: 'core.agent.secretRequest',
      plane: 'core',
      definitions: { queries: {}, instructions: definitions, streams: {} },
      schemaRevisions: {
        'core.agent.secretGuard.sync':
          CORE_AGENT_SECRET_GUARD_SCHEDULES_REVISION,
      },
      handlers: { queries: {}, instructions: handlers, streams: {} },
    }),
    leaseEnded: (id): void => {
      guard?.leaseEnded(id);
      for (const [handle, entry] of entries)
        if (entry.owner.lease === id) drop(handle);
    },
  };
}
