import { create, type StoreApi, type UseBoundStore } from 'zustand';
import {
  OrganizationOperationFailure,
  type CanopyClient,
} from '@canopy/app-core';
import { z } from 'zod';
import {
  PersonalOrganizationPromotionOutcomeSchema,
  OrganizationInviteResultSchema,
  PersonalProjectSchema,
} from '@canopy/protocol/organizations';
import type {
  OrganizationInviteResult,
  OrganizationInviteStatus,
  PersonalOrganizationPromotionOutcome,
  PersonalProject,
  PersonalProjectConversionRequest,
  PersonalProjectOperation,
  SendOrganizationInviteRequest,
  UpgradePersonalOrganizationRequest,
} from '@canopy/protocol/organizations';

export interface PersonalOrganizationUpgradePort {
  readonly desktopSessionId?: string;
  readonly isCurrent?: () => boolean;
  readonly reconcileInvite?: (
    organizationId: string,
    email: string,
  ) => Promise<OrganizationInviteStatus>;
  readonly canPromote: boolean;
  readonly canInvite: boolean;
  readonly canBringProjects: boolean;
  readonly promote: (
    request: UpgradePersonalOrganizationRequest,
  ) => Promise<PersonalOrganizationPromotionOutcome>;
  readonly invite: (
    organizationId: string,
    invite: SendOrganizationInviteRequest,
  ) => Promise<OrganizationInviteResult>;
  readonly listProjects: () => Promise<readonly PersonalProject[]>;
  readonly isHostOutdated?: (error: unknown) => boolean;
  readonly convert: (
    request: PersonalProjectConversionRequest,
  ) => Promise<PersonalProjectOperation>;
  readonly status: (
    operationId: string,
    acknowledgeTerminal?: true,
  ) => Promise<PersonalProjectOperation | null>;
  readonly onReconnect?: (listener: () => void) => () => void;
  readonly isLive?: () => boolean;
  readonly bindRun?: (
    desktopSessionId: string | undefined,
  ) => string | undefined;
}

export function personalOrganizationUpgradePortFromClient(
  client: CanopyClient,
): PersonalOrganizationUpgradePort {
  const capabilities = client.capabilities;
  return {
    canPromote: capabilities.personalOrganizationUpgrade === true,
    canInvite: capabilities.organizationInvites === true,
    canBringProjects: capabilities.personalProjectConversion === true,
    reconcileInvite: (organizationId, email) =>
      client.query('organization.inviteStatus', { organizationId, email }),
    promote: (request) =>
      client.command('personalOrganization.upgrade', request),
    invite: (organizationId, invite) =>
      client.command('organization.invite', { organizationId, invite }),
    listProjects: async () =>
      (await client.query('personalOrganization.projects', {})).projects,
    convert: (request) =>
      client.command('personalOrganization.convertProjects', request),
    status: (operationId, acknowledgeTerminal) =>
      client.query('personalOrganization.operationStatus', {
        operationId,
        acknowledgeTerminal,
      }),
  };
}

export interface PersonalOrganizationUpgradeRecord {
  readonly accountKey: string;
  readonly personalOrganizationId: string;
  readonly promotionOperationId: string;
  readonly conversionOperationId: string;
  readonly name: string;
  readonly selection: readonly string[];
  readonly inviteEmail: string;
  readonly promotion: PersonalOrganizationPromotionOutcome | null;
  readonly invite: OrganizationInviteResult | null;
  readonly desktopSessionId?: string;
  readonly submittedName?: string;
  readonly projects?: readonly PersonalProject[];
  readonly invitePending?: boolean;
  readonly inviteFailure?: PersonalOrganizationUpgradeFailure;
  readonly conversionFailure?: PersonalOrganizationUpgradeFailure;
  readonly existingOrganizationId?: string;
}

export function isRestorableUpgradeRecord(
  record: PersonalOrganizationUpgradeRecord,
  accountKey: string,
  personalOrganizationId: string,
): boolean {
  return (
    record.accountKey === accountKey &&
    (record.personalOrganizationId === personalOrganizationId ||
      record.promotion?.promotion.personalOrganizationId ===
        personalOrganizationId ||
      (record.promotion === null && record.submittedName !== undefined))
  );
}

export interface PersonalOrganizationUpgradeRecovery {
  readonly read: () => PersonalOrganizationUpgradeRecord | null;
  readonly write: (record: PersonalOrganizationUpgradeRecord | null) => boolean;
}

const RECOVERY_KEY_PREFIX = 'canopy.personal-organization-upgrade.v1:';

const RecoveryRecordSchema = z.object({
  accountKey: z.string().min(1),
  personalOrganizationId: z.string().min(1),
  promotionOperationId: z.string().min(1),
  conversionOperationId: z.string().min(1),
  name: z.string(),
  selection: z.array(z.string().min(1)),
  inviteEmail: z.string(),
  promotion: PersonalOrganizationPromotionOutcomeSchema.nullable(),
  invite: OrganizationInviteResultSchema.nullable(),
  desktopSessionId: z.string().optional(),
  submittedName: z.string().optional(),
  projects: z.array(PersonalProjectSchema).optional(),
  invitePending: z.boolean().optional(),
  inviteFailure: z
    .object({ code: z.string().nullable(), message: z.string() })
    .optional(),
  conversionFailure: z
    .object({ code: z.string().nullable(), message: z.string() })
    .optional(),
  existingOrganizationId: z.string().min(1).optional(),
});

export function createBrowserUpgradeRecovery(
  accountKey: string,
  storage: Pick<
    Storage,
    'getItem' | 'setItem' | 'removeItem'
  > | null = typeof globalThis.localStorage === 'undefined'
    ? null
    : globalThis.localStorage,
  scope?: string,
): PersonalOrganizationUpgradeRecovery {
  const key = `${RECOVERY_KEY_PREFIX}${accountKey}${scope ? `:${scope}` : ''}`;
  return {
    read: (): PersonalOrganizationUpgradeRecord | null => {
      try {
        const raw = storage?.getItem(key);
        if (raw === null || raw === undefined) return null;
        const parsed: unknown = JSON.parse(raw);
        const result = RecoveryRecordSchema.safeParse(parsed);
        return result.success && result.data.accountKey === accountKey
          ? result.data
          : null;
      } catch {
        return null;
      }
    },
    write: (record): boolean => {
      try {
        if (record === null) storage?.removeItem(key);
        else storage?.setItem(key, JSON.stringify(record));
        return true;
      } catch {
        return false;
      }
    },
  };
}

export type PersonalOrganizationUpgradePhase =
  | 'editing'
  | 'promoting'
  | 'converting'
  | 'inviting'
  | 'pending'
  | 'partial'
  | 'finished';

export interface PersonalProjectListState {
  readonly status: 'idle' | 'loading' | 'ready' | 'error' | 'host-outdated';
  readonly items: readonly PersonalProject[];
}

export interface PersonalOrganizationUpgradeFailure {
  readonly code: string | null;
  readonly message: string;
}

export interface PersonalOrganizationInviteState {
  readonly status: 'idle' | 'sending' | 'done' | 'failed' | 'pending';
  readonly result: OrganizationInviteResult | null;
  readonly failure: PersonalOrganizationUpgradeFailure | null;
}

export interface AdditionalOrganizationInvite {
  readonly id: string;
  readonly email: string;
  readonly status: 'sending' | 'done' | 'failed' | 'pending';
  readonly result: OrganizationInviteResult | null;
  readonly failure: PersonalOrganizationUpgradeFailure | null;
}

interface ChecklistReply {
  readonly isCurrent: () => boolean;
  readonly apply: <T>(write: () => T) => T | undefined;
}

interface RunOwner {
  readonly promotionOperationId: string;
  readonly conversionOperationId: string;
}

interface ConversionTicket {
  readonly isCurrent: () => boolean;
  readonly apply: (write: () => void) => void;
  readonly record: (write: () => void) => void;
}

type HostState = 'none' | 'other' | 'offline' | 'live';

export interface PersonalOrganizationUpgradeState {
  readonly phase: PersonalOrganizationUpgradePhase;
  readonly retired: boolean;
  readonly name: string;
  readonly inviteEmail: string;
  readonly projects: PersonalProjectListState;
  readonly selection: readonly string[];
  readonly withoutProjects: boolean;
  readonly promotion: PersonalOrganizationPromotionOutcome | null;
  readonly promotionFailure: PersonalOrganizationUpgradeFailure | null;
  readonly operation: PersonalProjectOperation | null;
  readonly conversionFailure: PersonalOrganizationUpgradeFailure | null;
  readonly invite: PersonalOrganizationInviteState;
  readonly additionalInvites: readonly AdditionalOrganizationInvite[];
  readonly setName: (name: string) => void;
  readonly setInviteEmail: (email: string) => void;
  readonly setProjectSelected: (workspaceId: string, selected: boolean) => void;
  readonly continueWithoutProjects: () => void;
  readonly loadProjects: () => Promise<void>;
  readonly submit: (options?: {
    readonly inviteRequired?: boolean;
  }) => Promise<void>;
  readonly acknowledgeProjectFailure: () => Promise<void>;
  readonly retryProjects: (workspaceIds: readonly string[]) => Promise<void>;
  readonly refreshOperation: () => Promise<void>;
  readonly rediscover: () => Promise<void>;
  readonly retryInvite: () => Promise<void>;
  readonly reconcileInvite: () => Promise<void>;
  readonly refreshPromotion: () => Promise<void>;
  readonly confirmContext: (organizationId: string) => void;
  readonly inviteExisting: (organizationId: string) => Promise<void>;
  readonly inviteAnother: (email: string) => Promise<boolean>;
  readonly retryAnother: (id: string) => Promise<void>;
  readonly restore: () => Promise<void>;
  readonly captureChecklistReply: () => ChecklistReply;
  readonly acknowledge: () => void;
  readonly dispose: () => void;
}

export type PersonalOrganizationUpgradeStore = UseBoundStore<
  StoreApi<PersonalOrganizationUpgradeState>
>;

export interface PersonalOrganizationUpgradeStoreOptions {
  readonly port: PersonalOrganizationUpgradePort;
  readonly accountKey: string;
  readonly personalOrganizationId: string;
  readonly defaultName?: string;
  readonly existingOrganizationId?: string;
  readonly recovery?: PersonalOrganizationUpgradeRecovery;
  readonly createId?: () => string;
  readonly pollIntervalMs?: number;
  readonly maxPolls?: number;
  readonly schedule?: (callback: () => void, delayMs: number) => () => void;
}

const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function failureOf(error: unknown): PersonalOrganizationUpgradeFailure {
  if (error instanceof OrganizationOperationFailure) {
    return { code: error.code, message: error.message };
  }
  return {
    code: null,
    message: error instanceof Error ? error.message : String(error),
  };
}

function isDefiniteRefusal(error: unknown): boolean {
  return (
    error instanceof OrganizationOperationFailure &&
    error.status !== undefined &&
    error.status >= 400 &&
    error.status < 500
  );
}

export function hasPendingProjects(
  operation: PersonalProjectOperation | null,
): boolean {
  return (
    operation !== null &&
    operation.projects.some((project) => project.outcome === 'pending')
  );
}

export function needsAttention(
  operation: PersonalProjectOperation | null,
): boolean {
  return (
    operation !== null &&
    operation.projects.some(
      (project) =>
        project.outcome !== 'moved' || project.refreshWarning === true,
    )
  );
}

const defaultSchedule = (
  callback: () => void,
  delayMs: number,
): (() => void) => {
  const handle = setTimeout(callback, delayMs);
  return () => clearTimeout(handle);
};

export function createPersonalOrganizationUpgradeStore({
  port,
  accountKey,
  personalOrganizationId,
  defaultName = '',
  existingOrganizationId: initialExistingOrganizationId,
  recovery,
  createId = (): string => globalThis.crypto.randomUUID(),
  pollIntervalMs = 3000,
  maxPolls = 40,
  schedule = defaultSchedule,
}: PersonalOrganizationUpgradeStoreOptions): PersonalOrganizationUpgradeStore {
  let alive = true;
  let checklistGeneration = 0;
  let busy = false;
  let loadedOnce = false;
  let cancelPoll: (() => void) | null = null;
  let polls = 0;
  let promotionOperationId = createId();
  let conversionOperationId = createId();
  const acknowledgments = new Set<string>();
  let originalPersonalOrganizationId = personalOrganizationId;
  let submittedName: string | undefined;
  let boundDesktopSessionId = port.bindRun?.(undefined);
  const portDesktopSessionId = (): string | undefined =>
    port.bindRun ? boundDesktopSessionId : port.desktopSessionId;
  const bringsProjects = (): boolean =>
    port.bindRun ? boundDesktopSessionId !== undefined : port.canBringProjects;
  let originalDesktopSessionId = portDesktopSessionId();
  let restoredSubmission = false;
  let placeholderOperation = false;
  let stopReconnect: (() => void) | undefined;
  let conversionVersion = 0;
  const savedRuns = new Set<string>();
  let unsaved: { run: string; over: string | null } | null = null;
  let existingOrganizationId: string | null =
    initialExistingOrganizationId ?? null;
  const contextCurrent = (): boolean => alive && (port.isCurrent?.() ?? true);
  const captureChecklistReply = (): ChecklistReply => {
    const generation = checklistGeneration;
    const isCurrent = (): boolean =>
      generation === checklistGeneration && contextCurrent();
    return {
      isCurrent,
      apply: (write) => (isCurrent() ? write() : undefined),
    };
  };
  const OFFLINE: PersonalOrganizationUpgradeFailure = {
    code: 'offline',
    message: 'Reconnect the original desktop to continue these projects.',
  };
  const store = create<PersonalOrganizationUpgradeState>((set, get) => {
    const active = (): boolean => !get().retired && contextCurrent();
    const hostState = (selection = get().selection): HostState =>
      selection.length === 0
        ? 'none'
        : portDesktopSessionId() !== originalDesktopSessionId
          ? 'other'
          : (port.isLive?.() ?? true)
            ? 'live'
            : 'offline';
    const projectsCurrent = (): boolean => {
      const host = hostState();
      return active() && (host === 'live' || host === 'offline');
    };
    const projectsLive = (): boolean => active() && hostState() === 'live';

    const runOwner = (): RunOwner => ({
      promotionOperationId,
      conversionOperationId,
    });
    const names = (
      saved: PersonalOrganizationUpgradeRecord,
      owner: RunOwner,
    ): boolean =>
      saved.promotionOperationId === owner.promotionOperationId &&
      saved.conversionOperationId === owner.conversionOperationId;
    const runKey = (owner: RunOwner): string =>
      `${owner.promotionOperationId} ${owner.conversionOperationId}`;
    const ownsRecord = (owner: RunOwner): boolean => {
      const saved = recovery?.read() ?? null;
      if (
        unsaved?.run === runKey(owner) &&
        unsaved.over === (saved === null ? null : runKey(saved))
      )
        return true;
      return saved === null
        ? !savedRuns.has(runKey(owner))
        : names(saved, owner);
    };
    const save = (clear: boolean): void => {
      const wrote = recovery?.write(clear ? null : recordOf()) ?? true;
      const saved = recovery?.read() ?? null;
      unsaved = wrote
        ? null
        : {
            run: runKey(runOwner()),
            over: saved === null ? null : runKey(saved),
          };
      if (saved !== null && names(saved, runOwner()))
        savedRuns.add(runKey(saved));
    };
    const recordOf = (): PersonalOrganizationUpgradeRecord => {
      const state = get();
      return {
        accountKey,
        personalOrganizationId: originalPersonalOrganizationId,
        promotionOperationId,
        conversionOperationId,
        name: state.name,
        selection: state.selection,
        inviteEmail: state.inviteEmail,
        promotion: state.promotion,
        invite: state.invite.result,
        ...(state.invite.status === 'failed' && state.invite.failure
          ? { inviteFailure: state.invite.failure }
          : {}),
        ...(state.conversionFailure
          ? { conversionFailure: state.conversionFailure }
          : {}),
        ...(existingOrganizationId ? { existingOrganizationId } : {}),
        ...(originalDesktopSessionId
          ? { desktopSessionId: originalDesktopSessionId }
          : {}),
        ...(submittedName ? { submittedName } : {}),
        projects: [...state.projects.items],
        invitePending:
          state.invite.status === 'pending' ||
          state.invite.status === 'sending',
      };
    };
    const commitRun = (
      owner: RunOwner,
      change?: () => void,
      clear = false,
    ): boolean => {
      if (!ownsRecord(owner)) return false;
      change?.();
      const saved = clear ? (recovery?.read() ?? null) : null;
      if (saved === null || names(saved, owner)) save(clear);
      return true;
    };
    const claimRecord = (change?: () => void): RunOwner => {
      change?.();
      save(false);
      return runOwner();
    };
    const captureTicket = (kind: 'read' | 'write'): ConversionTicket => {
      const checklist = captureChecklistReply();
      const owner = runOwner();
      const host = originalDesktopSessionId;
      const version = conversionVersion;
      const unchanged = (): boolean =>
        checklist.isCurrent() &&
        owner.conversionOperationId === conversionOperationId &&
        host === originalDesktopSessionId &&
        portDesktopSessionId() === host &&
        (kind === 'write' || version === conversionVersion);
      return {
        isCurrent: () => unchanged() && ownsRecord(owner),
        apply: (write) => {
          if (unchanged()) commitRun(owner, write);
        },
        record: (write) => {
          if (!unchanged()) return;
          commitRun(owner, () => {
            conversionVersion += 1;
            write();
          });
        },
      };
    };

    const teamId = (): string | null =>
      get().promotion?.promotion.organizationId ?? existingOrganizationId;
    const hasUnsentInvite = (): boolean =>
      get().invite.status === 'idle' &&
      EMAIL_SHAPE.test(get().inviteEmail.trim());
    const settledPhase = (): PersonalOrganizationUpgradePhase =>
      hasPendingProjects(get().operation) ||
      get().invite.status === 'pending' ||
      get().invite.status === 'sending'
        ? 'pending'
        : needsAttention(get().operation) ||
            get().conversionFailure !== null ||
            get().invite.status === 'failed' ||
            hasUnsentInvite()
          ? 'partial'
          : 'finished';

    const stopPolling = (): void => {
      cancelPoll?.();
      cancelPoll = null;
    };

    const applyOperation = (operation: PersonalProjectOperation): void => {
      placeholderOperation = false;
      if (restoredSubmission) {
        restoredSubmission = false;
        set({ selection: [...operation.selection] });
      }
      if (operation.terminalReason !== 'invalid-canopy-json') {
        set({ operation, conversionFailure: null });
        return;
      }
      const bound = new Set(
        operation.projects
          .filter(
            ({ stage }) =>
              stage === 'converted' ||
              stage === 'shared' ||
              stage === 'complete',
          )
          .map(({ workspaceId }) => workspaceId),
      );
      stopPolling();
      set({
        operation: null,
        selection: get().selection.filter((id) => !bound.has(id)),
        conversionFailure: {
          code: operation.terminalReason,
          message: operation.terminalReason,
        },
      });
    };

    const pollWhilePending = (): void => {
      stopPolling();
      if (
        !active() ||
        (!hasPendingProjects(get().operation) &&
          get().invite.status !== 'pending') ||
        polls >= maxPolls
      )
        return;
      const reply = captureChecklistReply();
      cancelPoll = schedule(() => {
        cancelPoll = null;
        if (!reply.isCurrent()) return;
        polls += 1;
        void get()
          .refreshOperation()
          .then(() => {
            if (reply.isCurrent()) return get().reconcileInvite();
          })
          .then(() => reply.apply(pollWhilePending));
      }, pollIntervalMs);
    };

    const adoptRecordedMove = async (): Promise<boolean> => {
      if (!restoredSubmission || !projectsLive()) return false;
      const ticket = captureTicket('read');
      try {
        const operation = await port.status(conversionOperationId);
        if (!ticket.isCurrent()) return true;
        ticket.record(() => {
          if (operation === null) {
            restoredSubmission = false;
            return;
          }
          applyOperation(operation);
          polls = 0;
          pollWhilePending();
        });
        return operation !== null;
      } catch (error) {
        ticket.apply(() => set({ conversionFailure: failureOf(error) }));
      }
      return true;
    };

    const convert = async (
      workspaceIds: readonly string[],
      retry: boolean,
    ): Promise<void> => {
      const ticket = captureTicket('write');
      if ((await adoptRecordedMove()) || !ticket.isCurrent()) return;
      const organizationId = teamId();
      if (organizationId === null || workspaceIds.length === 0) return;
      if (!projectsLive()) {
        set({ conversionFailure: OFFLINE });
        return;
      }
      set({ phase: 'converting', conversionFailure: null });
      conversionVersion += 1;
      const sent = captureTicket('read');
      try {
        const operation = await port.convert({
          operationId: conversionOperationId,
          organizationId,
          workspaceIds: [...get().selection],
          ...(retry ? { retryWorkspaceIds: [...workspaceIds] } : {}),
        });
        ticket.record(() => {
          applyOperation(operation);
          polls = 0;
          pollWhilePending();
        });
      } catch (error) {
        if (!sent.isCurrent()) return;
        sent.apply(() => set({ conversionFailure: failureOf(error) }));
        await get().refreshOperation();
      }
    };

    const sendInvite = async (organizationId: string): Promise<void> => {
      const email = get().inviteEmail.trim();
      if (!active() || !port.canInvite || !EMAIL_SHAPE.test(email)) return;
      if (get().invite.status === 'pending') {
        await get().reconcileInvite();
        return;
      }
      const reply = captureChecklistReply();
      const owner = runOwner();
      if (
        !commitRun(owner, () =>
          set({
            phase: get().promotion === null ? get().phase : 'inviting',
            invite: { status: 'sending', result: null, failure: null },
          }),
        )
      )
        return;
      try {
        const result = await port.invite(organizationId, { email });
        reply.apply(() =>
          commitRun(owner, () =>
            set({ invite: { status: 'done', result, failure: null } }),
          ),
        );
      } catch (error) {
        if (!reply.isCurrent()) return;
        const definite = isDefiniteRefusal(error);
        reply.apply(() =>
          commitRun(owner, () =>
            set({
              invite: {
                status: definite ? 'failed' : 'pending',
                result: null,
                failure: failureOf(error),
              },
            }),
          ),
        );
        if (!definite) await get().reconcileInvite();
      }
    };

    const updateAdditional = (
      id: string,
      patch: Partial<AdditionalOrganizationInvite>,
    ): void => {
      set({
        additionalInvites: get().additionalInvites.map((entry) =>
          entry.id === id ? { ...entry, ...patch } : entry,
        ),
      });
    };

    const confirmAdditional = async (
      organizationId: string,
      id: string,
      email: string,
      sendError: unknown,
    ): Promise<void> => {
      if (!port.reconcileInvite) {
        updateAdditional(id, {
          status: 'pending',
          failure: failureOf(sendError),
        });
        return;
      }
      const reply = captureChecklistReply();
      try {
        const status = await port.reconcileInvite(organizationId, email);
        reply.apply(() => {
          if (status.status === 'pending' || status.status === 'not-found')
            updateAdditional(id, {
              status: 'pending',
              failure: failureOf(sendError),
            });
          else updateAdditional(id, { status: 'done', result: status });
        });
      } catch (reconcileError) {
        reply.apply(() =>
          updateAdditional(id, {
            status: 'pending',
            failure: failureOf(reconcileError),
          }),
        );
      }
    };

    const sendAdditional = async (
      organizationId: string,
      id: string,
      email: string,
    ): Promise<void> => {
      const reply = captureChecklistReply();
      updateAdditional(id, { status: 'sending', result: null, failure: null });
      try {
        const result = await port.invite(organizationId, { email });
        reply.apply(() =>
          updateAdditional(id, { status: 'done', result, failure: null }),
        );
      } catch (error) {
        if (!reply.isCurrent()) return;
        if (isDefiniteRefusal(error))
          reply.apply(() =>
            updateAdditional(id, {
              status: 'failed',
              failure: failureOf(error),
            }),
          );
        else await confirmAdditional(organizationId, id, email, error);
      }
    };

    return {
      phase: 'editing',
      retired: false,
      name: defaultName,
      inviteEmail: '',
      projects: { status: 'idle', items: [] },
      selection: [],
      withoutProjects: false,
      promotion: null,
      promotionFailure: null,
      operation: null,
      conversionFailure: null,
      invite: { status: 'idle', result: null, failure: null },
      additionalInvites: [],

      setName: (name): void => {
        if (busy || !active() || get().promotion !== null) return;
        if (
          submittedName !== undefined &&
          get().promotionFailure?.code !== null
        ) {
          const code = get().promotionFailure?.code;
          if (
            code &&
            [
              'invalid_request',
              'creation_disabled',
              'not_found',
              'forbidden',
              'rate_limited',
              'provisioning_failed',
            ].includes(code)
          ) {
            promotionOperationId = createId();
            checklistGeneration += 1;
            submittedName = undefined;
          }
        }
        set({ name, promotionFailure: null });
      },
      setInviteEmail: (inviteEmail): void => {
        if (!active() || busy || get().invite.status === 'pending') return;
        set({
          inviteEmail,
          invite: { status: 'idle', result: null, failure: null },
        });
      },
      setProjectSelected: (workspaceId, selected): void => {
        if (!active() || busy || get().promotion !== null) return;
        const current = get().selection.filter((id) => id !== workspaceId);
        set({ selection: selected ? [...current, workspaceId] : current });
      },
      continueWithoutProjects: (): void =>
        set({ withoutProjects: true, selection: [] }),

      loadProjects: async (): Promise<void> => {
        if (!active() || !bringsProjects()) return;
        const reply = captureChecklistReply();
        set((state) => ({
          projects: { ...state.projects, status: 'loading' },
        }));
        try {
          const items = await port.listProjects();
          reply.apply(() => {
            const firstLoad = !loadedOnce;
            loadedOnce = true;
            const selection =
              firstLoad && !get().withoutProjects
                ? items.map((item) => item.workspaceId)
                : get().selection;
            set({
              projects: { status: 'ready', items },
              ...(get().promotion === null ? { selection } : {}),
            });
          });
        } catch (error) {
          const status =
            port.isHostOutdated?.(error) === true ? 'host-outdated' : 'error';
          reply.apply(() =>
            set((state) => ({
              projects: { ...state.projects, status },
            })),
          );
        }
      },

      submit: async (options): Promise<void> => {
        if (!active() || busy || !port.canPromote) return;
        const state = get();
        const name = state.name.trim();
        const email = state.inviteEmail.trim();
        if (name === '') return;
        if (
          options?.inviteRequired === true &&
          (!port.canInvite || !EMAIL_SHAPE.test(email))
        )
          return;
        if (email !== '' && !EMAIL_SHAPE.test(email)) return;
        const reply = captureChecklistReply();
        busy = true;
        try {
          let organizationId = teamId();
          let owner: RunOwner;
          if (organizationId === null) {
            submittedName ??= name;
            owner = claimRecord(() =>
              set({ phase: 'promoting', promotionFailure: null }),
            );
            try {
              const promotion = await port.promote({
                organizationId: originalPersonalOrganizationId,
                name: submittedName,
                operationId: promotionOperationId,
              });
              if (
                !reply.isCurrent() ||
                !commitRun(owner, () => set({ promotion }))
              )
                return;
              organizationId = promotion.promotion.organizationId;
            } catch (error) {
              reply.apply(() =>
                set({ phase: 'editing', promotionFailure: failureOf(error) }),
              );
              return;
            }
          } else owner = claimRecord();
          if (bringsProjects() && get().operation === null) {
            await convert(get().selection, false);
            if (!reply.isCurrent()) return;
          }
          if (get().invite.status !== 'done') {
            await sendInvite(organizationId);
          }
          reply.apply(() =>
            commitRun(owner, () => set({ phase: settledPhase() })),
          );
        } finally {
          busy = false;
        }
      },

      acknowledgeProjectFailure: async (): Promise<void> => {
        const id = conversionOperationId;
        if (
          !projectsCurrent() ||
          get().conversionFailure?.code !== 'invalid-canopy-json' ||
          acknowledgments.has(id)
        )
          return;
        const record = recovery?.read();
        if (
          recovery &&
          (record?.conversionOperationId !== id ||
            record.conversionFailure?.code !== 'invalid-canopy-json')
        )
          return;
        acknowledgments.add(id);
        try {
          await port.status(id, true);
        } catch {
        } finally {
          acknowledgments.delete(id);
        }
      },

      retryProjects: async (workspaceIds): Promise<void> => {
        if (!active() || busy || workspaceIds.length === 0) return;
        const reply = captureChecklistReply();
        let owner = runOwner();
        busy = true;
        try {
          const startFresh =
            get().conversionFailure?.code === 'invalid-canopy-json';
          if (startFresh) {
            if (!projectsCurrent()) return;
            void get().acknowledgeProjectFailure();
            if (
              !commitRun(owner, () => {
                conversionOperationId = createId();
                restoredSubmission = false;
                set({ conversionFailure: null });
              })
            )
              return;
            owner = runOwner();
          }
          await convert(workspaceIds, !startFresh);
          reply.apply(() =>
            commitRun(owner, () => set({ phase: settledPhase() })),
          );
        } finally {
          busy = false;
        }
      },

      refreshOperation: async (): Promise<void> => {
        if (
          !projectsLive() ||
          !bringsProjects() ||
          get().conversionFailure?.code === 'invalid-canopy-json' ||
          get().selection.length === 0
        )
          return;
        const ticket = captureTicket('read');
        try {
          const operation = await port.status(conversionOperationId);
          if (
            !ticket.isCurrent() ||
            get().conversionFailure?.code === 'invalid-canopy-json'
          )
            return;
          if (
            operation === null &&
            get().conversionFailure === null &&
            !placeholderOperation
          )
            return;
          ticket.record(() => {
            if (operation === null) {
              placeholderOperation = false;
              set({
                operation,
                conversionFailure: get().conversionFailure ?? {
                  code: null,
                  message: 'The desktop has not recorded this project move.',
                },
              });
            } else applyOperation(operation);
            if (!busy) set({ phase: settledPhase() });
          });
        } catch {
          if (!placeholderOperation) return;
          ticket.apply(() => {
            placeholderOperation = false;
            set({ operation: null, conversionFailure: OFFLINE });
            if (!busy) set({ phase: settledPhase() });
          });
        }
      },

      rediscover: async (): Promise<void> => {
        if (
          !projectsLive() ||
          (get().operation === null && get().conversionFailure === null)
        )
          return;
        const ticket = captureTicket('write');
        await get().refreshOperation();
        if (!ticket.isCurrent()) return;
        polls = 0;
        pollWhilePending();
      },

      retryInvite: async (): Promise<void> => {
        const organizationId = teamId();
        if (!active() || busy || organizationId === null) return;
        const reply = captureChecklistReply();
        const owner = runOwner();
        busy = true;
        try {
          await sendInvite(organizationId);
        } finally {
          busy = false;
          reply.apply(() =>
            commitRun(owner, () => set({ phase: settledPhase() })),
          );
        }
      },

      reconcileInvite: async (): Promise<void> => {
        const organizationId = teamId();
        if (
          !active() ||
          organizationId === null ||
          get().invite.status !== 'pending' ||
          !port.reconcileInvite
        )
          return;
        const reply = captureChecklistReply();
        const owner = runOwner();
        try {
          const result = await port.reconcileInvite(
            organizationId,
            get().inviteEmail.trim(),
          );
          reply.apply(() =>
            commitRun(owner, () => {
              if (result.status !== 'pending' && result.status !== 'not-found')
                set({ invite: { status: 'done', result, failure: null } });
              if (!busy) set({ phase: settledPhase() });
            }),
          );
        } catch (error) {
          if (
            !(error instanceof OrganizationOperationFailure) ||
            error.status === undefined ||
            error.status < 400 ||
            error.status === 429 ||
            error.status >= 500
          )
            return;
          reply.apply(() =>
            commitRun(owner, () => {
              set({
                invite: {
                  status: 'failed',
                  result: null,
                  failure: failureOf(error),
                },
              });
              if (!busy) set({ phase: settledPhase() });
            }),
          );
        }
      },

      refreshPromotion: async (): Promise<void> => {
        if (!active() || busy || get().promotion === null || !submittedName)
          return;
        const reply = captureChecklistReply();
        const owner = runOwner();
        busy = true;
        try {
          const promotion = await port.promote({
            organizationId: originalPersonalOrganizationId,
            name: submittedName,
            operationId: promotionOperationId,
          });
          reply.apply(() => commitRun(owner, () => set({ promotion })));
        } catch {
        } finally {
          busy = false;
        }
      },

      confirmContext: (organizationId): void => {
        const promotion = get().promotion;
        if (
          !active() ||
          !promotion ||
          promotion.promotion.organizationId !== organizationId
        )
          return;
        commitRun(runOwner(), () =>
          set({
            promotion: {
              ...promotion,
              contextSwitched: true,
              warnings: promotion.warnings.filter(
                (warning) =>
                  warning !== 'context-switch-failed' &&
                  warning !== 'account-refresh-failed',
              ),
            },
          }),
        );
      },

      inviteExisting: async (organizationId): Promise<void> => {
        if (!active() || busy) return;
        const reply = captureChecklistReply();
        existingOrganizationId = organizationId;
        claimRecord();
        busy = true;
        try {
          await sendInvite(organizationId);
        } finally {
          busy = false;
          reply.apply(() => set({ phase: settledPhase() }));
        }
      },

      inviteAnother: async (rawEmail): Promise<boolean> => {
        const organizationId = teamId();
        const email = rawEmail.trim();
        if (
          !active() ||
          !port.canInvite ||
          organizationId === null ||
          !EMAIL_SHAPE.test(email)
        )
          return false;
        const key = email.toLowerCase();
        const sameAddress = get().additionalInvites.find(
          (entry) => entry.email.toLowerCase() === key,
        );
        if (sameAddress?.status === 'sending') return false;
        if (sameAddress) {
          await sendAdditional(organizationId, sameAddress.id, email);
          return true;
        }
        const id = createId();
        set({
          additionalInvites: [
            ...get().additionalInvites,
            { id, email, status: 'sending', result: null, failure: null },
          ],
        });
        await sendAdditional(organizationId, id, email);
        return true;
      },

      retryAnother: async (id): Promise<void> => {
        const organizationId = teamId();
        const entry = get().additionalInvites.find((item) => item.id === id);
        if (
          !active() ||
          organizationId === null ||
          entry === undefined ||
          entry.status === 'sending'
        )
          return;
        await sendAdditional(organizationId, id, entry.email);
      },

      restore: async (): Promise<void> => {
        const record = recovery?.read() ?? null;
        if (
          !active() ||
          record === null ||
          !isRestorableUpgradeRecord(record, accountKey, personalOrganizationId)
        )
          return;
        if (promotionOperationId !== record.promotionOperationId)
          checklistGeneration += 1;
        promotionOperationId = record.promotionOperationId;
        conversionOperationId = record.conversionOperationId;
        savedRuns.add(runKey(record));
        originalPersonalOrganizationId = record.personalOrganizationId;
        existingOrganizationId = record.existingOrganizationId ?? null;
        submittedName =
          record.submittedName ?? (record.promotion ? record.name : undefined);
        const savedComputer =
          record.selection.length > 0 ? record.desktopSessionId : undefined;
        if (port.bindRun) boundDesktopSessionId = port.bindRun(savedComputer);
        originalDesktopSessionId =
          record.selection.length > 0 ? savedComputer : portDesktopSessionId();
        restoredSubmission =
          record.promotion === null && submittedName !== undefined;
        conversionVersion += 1;
        const reply = captureChecklistReply();
        const host = hostState(record.selection);
        placeholderOperation =
          record.conversionFailure?.code !== 'invalid-canopy-json' &&
          (record.promotion !== null || existingOrganizationId !== null) &&
          host === 'live';
        loadedOnce = true;
        set({
          name: record.name,
          inviteEmail: record.inviteEmail,
          selection: record.selection,
          promotion: record.promotion,
          conversionFailure: record.conversionFailure ?? null,
          projects: { status: 'idle', items: record.projects ?? [] },
          ...(placeholderOperation
            ? {
                operation: {
                  operationId: conversionOperationId,
                  organizationId:
                    record.promotion?.promotion.organizationId ??
                    existingOrganizationId ??
                    originalPersonalOrganizationId,
                  accountId: accountKey,
                  ...(originalDesktopSessionId
                    ? { desktopSessionId: originalDesktopSessionId }
                    : {}),
                  selection: [...record.selection],
                  projects: record.selection.map((workspaceId) => ({
                    workspaceId,
                    stage: 'queued' as const,
                    outcome: 'pending' as const,
                  })),
                  updatedAt: new Date().toISOString(),
                },
              }
            : { operation: null }),
          ...(record.invite !== null
            ? {
                invite: {
                  status: 'done',
                  result: record.invite,
                  failure: null,
                },
              }
            : {}),
          ...(record.invitePending
            ? { invite: { status: 'pending', result: null, failure: null } }
            : {}),
          ...(record.inviteFailure &&
          !record.invitePending &&
          record.invite === null
            ? {
                invite: {
                  status: 'failed',
                  result: null,
                  failure: record.inviteFailure,
                },
              }
            : {}),
          phase: record.promotion === null ? 'editing' : 'pending',
        });
        if (record.promotion !== null || existingOrganizationId !== null) {
          if (
            (host === 'other' || host === 'offline') &&
            record.conversionFailure?.code !== 'invalid-canopy-json'
          )
            set({ conversionFailure: OFFLINE });
          if (record.promotion !== null) await get().refreshOperation();
          if (!reply.isCurrent()) return;
          await get().reconcileInvite();
          if (!reply.isCurrent()) return;
          if (hasUnsentInvite()) await get().retryInvite();
          reply.apply(() => {
            set({ phase: settledPhase() });
            polls = 0;
            pollWhilePending();
          });
        }
      },

      captureChecklistReply,

      acknowledge: (): void => {
        const state = get();
        if (
          !state.retired &&
          (state.promotion !== null || existingOrganizationId !== null) &&
          state.phase === 'finished' &&
          !needsAttention(state.operation) &&
          state.conversionFailure === null &&
          (state.promotion === null ||
            (state.promotion.contextSwitched &&
              state.promotion.warnings.length === 0)) &&
          state.invite.status !== 'failed' &&
          state.invite.status !== 'pending' &&
          state.invite.status !== 'sending' &&
          !hasUnsentInvite()
        ) {
          checklistGeneration += 1;
          set({ retired: true });
          stopPolling();
          commitRun(runOwner(), undefined, true);
        }
      },

      dispose: (): void => {
        alive = false;
        stopPolling();
        stopReconnect?.();
        stopReconnect = undefined;
      },
    };
  });
  stopReconnect = port.onReconnect?.(() => {
    void store.getState().rediscover();
  });
  return store;
}
