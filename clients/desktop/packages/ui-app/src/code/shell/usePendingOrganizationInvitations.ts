'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AccountOrganizationSettingsClient } from '@canopy/app-core/settings';
import type { IncomingTeamInvitation } from '@canopy/protocol/settings/organization';
import type { WorkspaceContextOrganization } from '@canopy/protocol/workspace-context';
import { listIncomingInvitations } from '../../settings/organization/team-api';
import {
  settingsActionErrorCopy,
  settingsErrorFacts,
  SETTINGS_UNCERTAIN_ERROR_COPY,
} from '../../settings/errors/settings-error-copy';

export const INVITATION_UNAVAILABLE_COPY =
  'This invitation is no longer available.';

export const ACCEPTED_FOLLOW_UP_FALLBACK_COPY =
  "You joined the organization, but it couldn't open. Open Organizations to continue.";

export type PendingInvitationResponse =
  | { readonly kind: 'accepted' }
  | { readonly kind: 'declined' }
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'failed'; readonly message: string }
  | { readonly kind: 'cancelled' };

export interface PendingInvitationError {
  readonly message: string;
  readonly kind: 'action' | 'follow-up';
}

export interface SidebarContextInvitations {
  readonly items: readonly IncomingTeamInvitation[];
  readonly scope?: object | null;
  readonly pending: {
    readonly inviteId: string;
    readonly action: 'accept' | 'decline';
  } | null;
  readonly error: PendingInvitationError | null;
  readonly refresh: () => void;
  readonly accept: (
    invite: IncomingTeamInvitation,
    onAcknowledged?: () => void,
  ) => Promise<PendingInvitationResponse>;
  readonly decline: (
    invite: IncomingTeamInvitation,
  ) => Promise<PendingInvitationResponse>;
  readonly review: () => void;
  readonly dismissError: () => void;
  readonly cancelFollowUp?: () => void;
}

export interface AcceptedInvitationFollowUp {
  readonly invitation: IncomingTeamInvitation;
  readonly before: readonly WorkspaceContextOrganization[];
  readonly signal: AbortSignal;
}

export interface PendingOrganizationInvitationsOptions {
  readonly client: AccountOrganizationSettingsClient | null;
  readonly accountKey: string | null;
  readonly initialSnapshot?: {
    readonly accountKey: string;
    readonly items: readonly IncomingTeamInvitation[];
  };
  readonly refreshSignal: unknown;
  readonly readMemberships: () => readonly WorkspaceContextOrganization[];
  readonly onAccepted: (
    followUp: AcceptedInvitationFollowUp,
  ) => Promise<string | null>;
  readonly onReview: () => void;
  readonly reconcileAccount?: () => Promise<void>;
}

interface Scope {
  readonly client: AccountOrganizationSettingsClient;
  readonly accountKey: string;
  readonly abort: AbortController;
  readonly consumed: Set<string>;
  readSequence: number;
  staleThrough: number;
  reading: Promise<void> | null;
  followUp: AbortController | null;
  trailing: boolean;
  responding: boolean;
}

interface ScopedState<T> {
  readonly scope: Scope | null;
  readonly value: T;
}

const EMPTY: readonly IncomingTeamInvitation[] = [];

function createScope(
  client: AccountOrganizationSettingsClient,
  accountKey: string,
): Scope {
  return {
    client,
    accountKey,
    abort: new AbortController(),
    consumed: new Set(),
    readSequence: 0,
    staleThrough: 0,
    reading: null,
    followUp: null,
    trailing: false,
    responding: false,
  };
}

export function usePendingOrganizationInvitations({
  client,
  accountKey,
  initialSnapshot,
  refreshSignal,
  readMemberships,
  onAccepted,
  onReview,
  reconcileAccount,
}: PendingOrganizationInvitationsOptions): SidebarContextInvitations {
  const [initialState] = useState(() => {
    const scope =
      client !== null &&
      accountKey !== null &&
      initialSnapshot?.accountKey === accountKey
        ? createScope(client, accountKey)
        : null;
    return { scope, items: scope ? (initialSnapshot?.items ?? EMPTY) : EMPTY };
  });
  const initialActivation = useRef(true);
  const scopeRef = useRef<Scope | null>(initialState.scope);
  const callbacks = useRef({
    readMemberships,
    onAccepted,
    onReview,
    reconcileAccount,
  });
  useEffect(() => {
    callbacks.current = {
      readMemberships,
      onAccepted,
      onReview,
      reconcileAccount,
    };
  });

  const [list, setList] = useState<
    ScopedState<readonly IncomingTeamInvitation[]>
  >({
    scope: initialState.scope,
    value: initialState.items,
  });
  const [pending, setPending] = useState<
    ScopedState<SidebarContextInvitations['pending']>
  >({ scope: null, value: null });
  const [error, setError] = useState<
    ScopedState<PendingInvitationError | null>
  >({ scope: null, value: null });

  const read = useCallback((target: Scope): Promise<void> => {
    if (target.reading !== null) {
      target.trailing = true;
      return target.reading;
    }
    const run = async (): Promise<void> => {
      do {
        target.trailing = false;
        const sequence = ++target.readSequence;
        try {
          const invitations = await listIncomingInvitations(target.client);
          if (scopeRef.current === target && sequence > target.staleThrough) {
            setList({
              scope: target,
              value: invitations.filter(
                (invite) => !target.consumed.has(invite.id),
              ),
            });
          }
        } catch {}
      } while (target.trailing && scopeRef.current === target);
    };
    target.reading = run().finally((): void => {
      target.reading = null;
    });
    return target.reading;
  }, []);

  useEffect(() => {
    if (client === null || accountKey === null) {
      scopeRef.current = null;
      return undefined;
    }
    const seeded = initialActivation.current ? initialState.scope : null;
    initialActivation.current = false;
    const scope =
      seeded?.client === client && seeded.accountKey === accountKey
        ? seeded
        : createScope(client, accountKey);
    scopeRef.current = scope;
    if (scope !== seeded) void read(scope);
    return (): void => {
      scope.abort.abort();
      scope.followUp?.abort();
      if (scopeRef.current === scope) scopeRef.current = null;
    };
  }, [accountKey, client, initialState.scope, read]);

  const lastSignal = useRef(refreshSignal);
  useEffect(() => {
    if (Object.is(lastSignal.current, refreshSignal)) return;
    lastSignal.current = refreshSignal;
    const current = scopeRef.current;
    if (current !== null) void read(current);
  }, [read, refreshSignal]);

  const refresh = useCallback((): void => {
    const current = scopeRef.current;
    if (current !== null) void read(current);
  }, [read]);

  const consume = useCallback(
    (target: Scope, inviteId: string): void => {
      target.consumed.add(inviteId);
      target.staleThrough = target.readSequence;
      setList((current) =>
        current.scope === target
          ? {
              scope: target,
              value: current.value.filter((invite) => invite.id !== inviteId),
            }
          : current,
      );
      void read(target);
    },
    [read],
  );

  const respond = useCallback(
    async (
      invite: IncomingTeamInvitation,
      action: 'accept' | 'decline',
      onAcknowledged?: () => void,
    ): Promise<PendingInvitationResponse> => {
      const target = scopeRef.current;
      if (target === null || target.responding) return { kind: 'cancelled' };
      target.responding = true;
      const followUp = action === 'accept' ? new AbortController() : null;
      target.followUp = followUp;
      const live = (): boolean =>
        scopeRef.current === target && !target.abort.signal.aborted;
      const before =
        action === 'accept' ? callbacks.current.readMemberships() : [];
      setPending({ scope: target, value: { inviteId: invite.id, action } });
      setError({ scope: target, value: null });
      try {
        try {
          await target.client.write('organization.invitations.respond', {
            inviteId: invite.id,
            action,
          });
        } catch (err: unknown) {
          if (!live()) return { kind: 'cancelled' };
          const facts = settingsErrorFacts(err);
          if (facts.status === 404) {
            consume(target, invite.id);
            setError({
              scope: target,
              value: { kind: 'action', message: INVITATION_UNAVAILABLE_COPY },
            });
            await callbacks.current.reconcileAccount?.().catch(() => undefined);
            return live() ? { kind: 'unavailable' } : { kind: 'cancelled' };
          }
          const message = settingsActionErrorCopy(err, {
            known: [{ code: 'uncertain', copy: SETTINGS_UNCERTAIN_ERROR_COPY }],
            action:
              action === 'accept'
                ? 'accept the invitation'
                : 'decline the invitation',
          });
          setError({ scope: target, value: { kind: 'action', message } });
          await read(target);
          if (!live()) return { kind: 'cancelled' };
          await callbacks.current.reconcileAccount?.().catch(() => undefined);
          return live() ? { kind: 'failed', message } : { kind: 'cancelled' };
        }
        if (!live()) return { kind: 'cancelled' };
        consume(target, invite.id);
        if (action === 'decline') return { kind: 'declined' };
        if (followUp === null || followUp.signal.aborted)
          return { kind: 'cancelled' };
        onAcknowledged?.();
        let timedOut = false;
        let release: (message: string | null) => void = () => {};
        const cancelled = new Promise<string | null>((resolve) => {
          release = resolve;
        });
        const abort = (): void =>
          release(timedOut ? ACCEPTED_FOLLOW_UP_FALLBACK_COPY : null);
        followUp.signal.addEventListener('abort', abort);
        const timeout = setTimeout((): void => {
          timedOut = true;
          followUp.abort();
        }, 15_000);
        const followUpError = await Promise.race([
          callbacks.current
            .onAccepted({ invitation: invite, before, signal: followUp.signal })
            .catch((): string => ACCEPTED_FOLLOW_UP_FALLBACK_COPY),
          cancelled,
        ]);
        clearTimeout(timeout);
        followUp.signal.removeEventListener('abort', abort);
        if (target.followUp === followUp) target.followUp = null;

        if (live() && followUpError !== null) {
          setError({
            scope: target,
            value: { kind: 'follow-up', message: followUpError },
          });
        }
        return live() && (!followUp.signal.aborted || timedOut)
          ? { kind: 'accepted' }
          : { kind: 'cancelled' };
      } finally {
        if (target.followUp === followUp) target.followUp = null;
        target.responding = false;
        setPending((current) =>
          current.scope === target ? { scope: target, value: null } : current,
        );
      }
    },
    [consume, read],
  );

  const cancelFollowUp = useCallback((): void => {
    scopeRef.current?.followUp?.abort();
  }, []);

  const accept = useCallback(
    (invite: IncomingTeamInvitation, onAcknowledged?: () => void) =>
      respond(invite, 'accept', onAcknowledged),
    [respond],
  );
  const decline = useCallback(
    (invite: IncomingTeamInvitation) => respond(invite, 'decline'),
    [respond],
  );
  const review = useCallback((): void => callbacks.current.onReview(), []);
  const dismissError = useCallback((): void => {
    setError((current) =>
      current.value === null ? current : { scope: current.scope, value: null },
    );
  }, []);

  const current = (state: ScopedState<unknown>): boolean =>
    state.scope !== null &&
    state.scope === scopeRef.current &&
    state.scope.client === client &&
    state.scope.accountKey === accountKey;
  const items = current(list) ? list.value : EMPTY;
  const pendingValue = current(pending) ? pending.value : null;
  const errorValue = current(error) ? error.value : null;
  return useMemo(
    () => ({
      items,
      scope: scopeRef.current,
      pending: pendingValue,
      error: errorValue,
      refresh,
      accept,
      decline,
      review,
      dismissError,
      cancelFollowUp,
    }),
    [
      items,
      pendingValue,
      errorValue,
      refresh,
      accept,
      decline,
      review,
      dismissError,
      cancelFollowUp,
    ],
  );
}
