/** @jest-environment jsdom */
/**
 * CAN-6501 PR 7a: the main window's Share dialog reads its preview and saves
 * its approved scope through core.publication on the renderer relay. A remote
 * window, where the relay is blocked, keeps the shared-containers channels.
 * Only a reply too large for the relay falls back to a channel. A save is
 * sent once under its own key and never again, so it cannot overwrite a newer
 * save; one its reply doesn't settle is read from core again, never rolled
 * back. A preview past the relay's deadline is told apart from other
 * failures.
 */
import { act, type JSX } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { SharedContainerSharePreview } from '@canopy/desktop-shared/types';
import {
  shareDialogError,
  useSharePreview,
  type UseSharePreviewResult,
} from '../useSharePreview';
import {
  REVOKE_ERROR_LABEL,
  SCOPE_SAVE_ERROR_LABEL,
  SCOPE_SAVE_UNCONFIRMED_LABEL,
  SCOPE_SAVE_UNREAD_LABEL,
} from '../shareCopy';
import type { ShareRequestScope } from '../shareRequestScope';
import { CANOPY_CORE_RELAY_DEADLINE_MS } from '../../../../../../shared/canopy-core-relay';

jest.mock('@/lib/panels/persistence-bridge', () => ({
  flushPanelLayoutSaveForWorktree: (): Promise<void> => Promise.resolve(),
}));
jest.mock('@canopy/desktop-instrumentation/client', () => ({
  reportClientAppError: jest.fn(),
}));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const ORG_ID = '00000000-0000-4000-8000-00000000a001';
const TARGET = {
  projectId: 'proj',
  worktreeId: 'wt',
  organizationId: ORG_ID,
  containerType: 'CODE_WORKTREE' as const,
};
const PREVIEW: SharedContainerSharePreview = {
  containerType: 'CODE_WORKTREE',
  chatCount: 0,
  planCount: 0,
  attachmentCount: 0,
  noteCount: 0,
  promptCount: 0,
  notes: [],
  prompts: [],
  startPage: null,
  dirtyFileCount: 0,
  untrackedCandidates: ['a.txt', 'b.txt'],
  untrackedCandidateCount: 2,
  defaultIncludedFilePaths: ['a.txt', 'b.txt'],
  approvedFileScope: { includedPaths: [] },
  artifactBudget: { used: 3, limit: 100 },
};
type StoredScope = { includedPaths: string[]; excludedPaths?: string[] };
// The preview main builds for `scope`: excluded paths leave the default files,
// and the budget counts the base artifact plus those files.
const previewFor = (scope: StoredScope): SharedContainerSharePreview => {
  const excluded = new Set(scope.excludedPaths ?? []);
  const defaultIncludedFilePaths = PREVIEW.untrackedCandidates.filter(
    (path) => !excluded.has(path),
  );
  return {
    ...PREVIEW,
    approvedFileScope: scope,
    defaultIncludedFilePaths,
    artifactBudget: {
      ...PREVIEW.artifactBudget,
      used: 1 + defaultIncludedFilePaths.length,
    },
  };
};

type Reply =
  | { ok: true; value: unknown }
  | {
      ok: false;
      error: {
        kind: string;
        message: string;
        retry: { kind: string; resource?: string };
      };
    };
const refusal = (
  kind: string,
  retry: { kind: string; resource?: string },
): Reply => ({ ok: false, error: { kind, message: `${kind} refusal`, retry } });
// What the relay answers a query past its deadline.
const TIMED_OUT = refusal('deadline_exceeded', { kind: 'same_request' });
const UNKNOWN_OUTCOME = refusal('deadline_exceeded', {
  kind: 'same_idempotency_key',
});
const TOO_LARGE = refusal('resource_exhausted', {
  kind: 'after_refresh',
  resource: 'reply',
});
const COMMITTED_TOO_LARGE = refusal('resource_exhausted', {
  kind: 'same_idempotency_key',
});
const BUSY = refusal('resource_exhausted', {
  kind: 'after_refresh',
  resource: 'relay',
});

interface RelayRequest {
  kind: string;
  method: string;
  params: Record<string, unknown> & { _meta?: { idempotencyKey: string } };
}

/*
 * A relay over a stub store: a save that runs writes its scope, a preview or
 * scope read answers the store, and a queued reply (or a step that changes the store
 * first, as another writer would) answers in its place.
 */
type Step = (
  request: RelayRequest,
  write: (params: Record<string, unknown>) => unknown,
) => Reply | Promise<Reply>;

function stubWindow(
  mode: 'local' | 'remote',
  replies: Partial<Record<string, (Reply | Step)[]>>,
  sharedContainers: Record<string, unknown> = {},
): {
  invoke: jest.Mock<Promise<Reply>, [RelayRequest]>;
  preview: jest.Mock;
  saveFileScope: jest.Mock;
  store: { scope: StoredScope };
} {
  const store: { scope: StoredScope } = { scope: { includedPaths: [] } };
  const write = (
    params: Record<string, unknown>,
  ): { fileScope: StoredScope } => {
    const { includedPaths, excludedPaths } = params as StoredScope;
    store.scope = {
      includedPaths,
      ...(excludedPaths ? { excludedPaths } : {}),
    };
    return { fileScope: store.scope };
  };
  const invoke = jest.fn((request: RelayRequest): Promise<Reply> => {
    const queued = replies[request.method]?.shift();
    if (queued)
      return Promise.resolve(
        typeof queued === 'function' ? queued(request, write) : queued,
      );
    const value =
      request.method === 'core.publication.preview.get'
        ? previewFor(store.scope)
        : write(request.params);
    return Promise.resolve({ ok: true, value });
  });
  const preview = jest.fn(() => Promise.resolve(previewFor(store.scope)));
  const saveFileScope = jest.fn((params: Record<string, unknown>) =>
    Promise.resolve(write(params)),
  );
  Object.defineProperty(window, 'canopyCore', {
    configurable: true,
    value: { invoke },
  });
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      remoteControl: { getContext: () => ({ mode }) },
      sharedContainers: { preview, saveFileScope, ...sharedContainers },
    },
  });
  return { invoke, preview, saveFileScope, store };
}

const scope: ShareRequestScope = {
  cancelledRef: { current: false },
  activeOrganizationIdRef: { current: ORG_ID },
  // A request is stale once the dialog has moved to another owner.
  isStale: (organizationId) =>
    organizationId !== scope.activeOrganizationIdRef.current,
  setActiveOrganizationId: () => undefined,
};

let root: Root | null = null;
let container: HTMLDivElement | null = null;
afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

async function flush(): Promise<void> {
  for (let index = 0; index < 5; index += 1)
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
}

async function mountShare(
  onScopeError = jest.fn(),
  { eligible = true }: { eligible?: boolean } = {},
): Promise<{
  current: () => UseSharePreviewResult;
  onScopeError: jest.Mock;
  notices: (string | null)[];
  dialogError: () => string | null;
  showInlineError: (message: string) => void;
  switchOwner: (ownerKey: string) => Promise<void>;
  switchOwnerInPlace: (ownerKey: string) => Promise<void>;
  rerender: () => Promise<void>;
  switchWorktree: (worktreeId: string) => Promise<void>;
}> {
  scope.activeOrganizationIdRef.current = ORG_ID;
  let latest: UseSharePreviewResult | null = null;
  // Every scope notice the hook rendered, and the modal's one inline error,
  // which invite and revocation failures share with onScopeError.
  const notices: (string | null)[] = [];
  let inlineError: string | null = null;
  const reportScopeError = (message: string | null): void => {
    inlineError = message;
    onScopeError(message);
  };
  function Harness({
    ownerKey,
    resetToken,
    worktreeId = TARGET.worktreeId,
  }: {
    ownerKey: string;
    resetToken: number;
    worktreeId?: string;
  }): JSX.Element | null {
    latest = useSharePreview({
      projectId: TARGET.projectId,
      worktreeId,
      ownerKey,
      containerType: TARGET.containerType,
      newInvitesEnabled: true,
      eligible,
      scope,
      onScopeError: reportScopeError,
      resetToken,
    });
    notices.push(latest.scopeNotice);
    return null;
  }
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  let resets = 0;
  act(() => root?.render(<Harness ownerKey={ORG_ID} resetToken={resets} />));
  await flush();
  return {
    current: (): UseSharePreviewResult => {
      if (!latest) throw new Error('The hook did not render');
      return latest;
    },
    onScopeError,
    notices,
    // What the dialog shows in its one error slot, as the modal combines it.
    dialogError: (): string | null =>
      shareDialogError(inlineError, latest?.scopeNotice ?? null),
    showInlineError: (message: string): void => {
      inlineError = message;
    },
    // A target change resets the dialog, as the modal does.
    switchOwner: async (ownerKey: string): Promise<void> => {
      scope.activeOrganizationIdRef.current = ownerKey;
      resets += 1;
      act(() =>
        root?.render(<Harness ownerKey={ownerKey} resetToken={resets} />),
      );
      await flush();
    },
    // The owner changed with no reset token bump, as an eligibility re-probe
    // or an audience change before eligibility is known does.
    switchOwnerInPlace: async (ownerKey: string): Promise<void> => {
      scope.activeOrganizationIdRef.current = ownerKey;
      act(() =>
        root?.render(<Harness ownerKey={ownerKey} resetToken={resets} />),
      );
      await flush();
    },
    rerender: async (): Promise<void> => {
      act(() =>
        root?.render(
          <Harness
            ownerKey={scope.activeOrganizationIdRef.current}
            resetToken={resets}
          />,
        ),
      );
      await flush();
    },
    // The open dialog retargeted to another worktree of the same owner, as an
    // agent's share request does: the modal bumps no reset token for it.
    switchWorktree: async (worktreeId: string): Promise<void> => {
      act(() =>
        root?.render(
          <Harness
            ownerKey={scope.activeOrganizationIdRef.current}
            resetToken={resets}
            worktreeId={worktreeId}
          />,
        ),
      );
      await flush();
    },
  };
}

const methods = (invoke: jest.Mock<Promise<Reply>, [RelayRequest]>): string[] =>
  invoke.mock.calls.map(([request]) => request.method);

describe("the main window's Share dialog on core.publication (CAN-6501 PR 7a)", () => {
  it('reads the preview through core.publication.preview.get on the relay, not the channel', async () => {
    const { invoke, preview } = stubWindow('local', {});
    const share = await mountShare();

    expect(invoke.mock.calls.map(([request]) => request)).toEqual([
      {
        kind: 'request',
        method: 'core.publication.preview.get',
        params: TARGET,
      },
    ]);
    expect(preview).not.toHaveBeenCalled();
    expect(share.current().preview).toEqual(PREVIEW);
    expect(share.current().previewFailed).toBe(false);
  });

  it('saves the scope keyed through core.publication.fileScope.update, then re-reads the preview on the relay', async () => {
    const { invoke, preview, saveFileScope } = stubWindow('local', {});
    const share = await mountShare();
    expect(share.current().includedFilePaths).toContain('a.txt');
    act(() => share.current().handleFileScopeChange('a.txt', false));
    await flush();

    const save = invoke.mock.calls[1]?.[0];
    const { _meta: meta, ...params } = save?.params ?? {};
    expect(save?.method).toBe('core.publication.fileScope.update');
    expect(params).toEqual({
      projectId: 'proj',
      worktreeId: 'wt',
      includedPaths: [],
      excludedPaths: ['a.txt'],
      excludedNoteIds: [],
      excludedPromptIds: [],
      runSharingDisabled: false,
      excludedRunScripts: [],
    });
    expect(typeof meta?.idempotencyKey).toBe('string');
    expect(methods(invoke)).toEqual([
      'core.publication.preview.get',
      'core.publication.fileScope.update',
      'core.publication.preview.get',
    ]);
    expect(saveFileScope).not.toHaveBeenCalled();
    expect(preview).not.toHaveBeenCalled();
    expect(share.current().approvedExcludedPaths).toEqual(['a.txt']);
  });

  it('keeps the channels in a remote window, which the relay does not serve', async () => {
    const { invoke, preview, saveFileScope } = stubWindow('remote', {});
    const share = await mountShare();
    act(() => share.current().handleFileScopeChange('a.txt', false));
    await flush();

    expect(invoke).not.toHaveBeenCalled();
    expect(preview).toHaveBeenCalledTimes(2);
    expect(saveFileScope).toHaveBeenCalledTimes(1);
    expect(share.current().approvedExcludedPaths).toEqual(['a.txt']);
  });

  it('reads a preview too large for the relay over the channel, and nothing else', async () => {
    const tooLarge = stubWindow('local', {
      'core.publication.preview.get': [TOO_LARGE],
    });
    expect((await mountShare()).current().preview).toEqual(PREVIEW);
    expect(tooLarge.preview).toHaveBeenCalledTimes(1);
    act(() => root?.unmount());

    const refused = stubWindow('local', {
      'core.publication.preview.get': [
        refusal('capability_unavailable', { kind: 'never' }),
      ],
    });
    const share = await mountShare();
    expect(share.current().preview).toBeNull();
    expect(share.current().previewFailed).toBe(true);
    expect(share.current().previewTimedOut).toBe(false);
    expect(refused.preview).not.toHaveBeenCalled();
  });

  it('tells a preview past the relay deadline apart from other failures', async () => {
    const { preview } = stubWindow('local', {
      'core.publication.preview.get': [TIMED_OUT],
    });
    const share = await mountShare();

    expect(share.current().previewFailed).toBe(true);
    expect(share.current().previewTimedOut).toBe(true);
    // A timed-out read is not retried over the channel.
    expect(preview).not.toHaveBeenCalled();
  });

  const count = (
    invoke: jest.Mock<Promise<Reply>, [RelayRequest]>,
    method: string,
  ): number => methods(invoke).filter((called) => called === method).length;
  const saves = (invoke: jest.Mock<Promise<Reply>, [RelayRequest]>): number =>
    count(invoke, 'core.publication.fileScope.update');
  const reads = (invoke: jest.Mock<Promise<Reply>, [RelayRequest]>): number =>
    count(invoke, 'core.publication.preview.get');
  const OK_PREVIEW: Reply = { ok: true, value: PREVIEW };
  const newer = { includedPaths: [], excludedPaths: ['a.txt', 'b.txt'] };
  const older = { includedPaths: [], excludedPaths: ['a.txt'] };
  const held = (): { step: Step; answer: (reply: Reply) => void } => {
    let answer: (reply: Reply) => void = () => undefined;
    return {
      step: (): Promise<Reply> =>
        new Promise((resolve) => {
          answer = resolve;
        }),
      answer: (reply) => answer(reply),
    };
  };
  const lastSave = (
    invoke: jest.Mock<Promise<Reply>, [RelayRequest]>,
  ): Record<string, unknown> =>
    invoke.mock.calls
      .map(([request]) => request)
      .filter(
        (request) => request.method === 'core.publication.fileScope.update',
      )
      .at(-1)?.params ?? {};

  /*
   * After a save its reply doesn't settle (lost, committed but too large, or
   * failed), the dialog never rolls back, writes nothing built from its own
   * selections until a fresh core read replaces them, and takes them only
   * from the newest read.
   */

  it('never re-sends a save whose outcome was lost, so a newer save keeps its exclusions', async () => {
    const { invoke, saveFileScope, store } = stubWindow('local', {
      'core.publication.fileScope.update': [
        // Core abandoned the save at its deadline; another writer then
        // commits a newer scope that also excludes b.txt.
        (): Reply => {
          store.scope = newer;
          return UNKNOWN_OUTCOME;
        },
      ],
    });
    const share = await mountShare();
    act(() => share.current().handleFileScopeChange('a.txt', false));
    await flush();

    expect(store.scope).toEqual(newer);
    expect(saves(invoke)).toBe(1);
    expect(reads(invoke)).toBe(2);
    expect(saveFileScope).not.toHaveBeenCalled();
    // The dialog shows the newest read, not a rollback.
    expect(share.current().approvedExcludedPaths).toEqual(['a.txt', 'b.txt']);
    expect(share.current().scopeNotice).toBe(SCOPE_SAVE_UNCONFIRMED_LABEL);
  });

  it('reads a save that timed out again rather than letting a busy relay settle it as failed', async () => {
    const { invoke } = stubWindow('local', {
      'core.publication.fileScope.update': [
        UNKNOWN_OUTCOME,
        BUSY,
        BUSY,
        BUSY,
        BUSY,
      ],
    });
    const share = await mountShare();
    act(() => share.current().handleFileScopeChange('a.txt', false));
    // Outlast the busy back-off (50, 150 and 400 ms) a re-send would take.
    await act(() => new Promise((resolve) => setTimeout(resolve, 700)));
    await flush();

    expect(share.notices).not.toContain(SCOPE_SAVE_ERROR_LABEL);
    expect(share.current().scopeNotice).toBe(SCOPE_SAVE_UNCONFIRMED_LABEL);
    expect(saves(invoke)).toBe(1);
    expect(share.current().approvedExcludedPaths).toBeUndefined();
    expect(share.current().preview).not.toBeNull();
  });

  it('reads a save cancelled under its key again instead of running it again', async () => {
    const { invoke } = stubWindow('local', {
      'core.publication.fileScope.update': [
        refusal('cancelled', { kind: 'same_idempotency_key' }),
      ],
    });
    const share = await mountShare();
    act(() => share.current().handleFileScopeChange('a.txt', false));
    await flush();

    expect(saves(invoke)).toBe(1);
    expect(reads(invoke)).toBe(2);
    expect(share.current().scopeNotice).toBe(SCOPE_SAVE_UNCONFIRMED_LABEL);
  });

  it('hides the scope when a lost save cannot be read again either, without rolling back', async () => {
    const { invoke } = stubWindow('local', {
      'core.publication.fileScope.update': [
        UNKNOWN_OUTCOME,
        UNKNOWN_OUTCOME,
        UNKNOWN_OUTCOME,
      ],
      'core.publication.preview.get': [OK_PREVIEW, TIMED_OUT],
    });
    const share = await mountShare();
    act(() => share.current().handleFileScopeChange('a.txt', false));
    await flush();

    expect(share.current().preview).toBeNull();
    expect(share.current().previewFailed).toBe(true);
    expect(share.current().scopeNotice).toBe(SCOPE_SAVE_UNREAD_LABEL);
    expect(saves(invoke)).toBe(1);
  });

  it('hides the scope, without rolling back, when a committed save cannot be read again', async () => {
    const { invoke } = stubWindow('local', {
      'core.publication.fileScope.update': [
        (request, write): Reply => {
          write(request.params);
          return COMMITTED_TOO_LARGE;
        },
      ],
      'core.publication.preview.get': [OK_PREVIEW, TIMED_OUT],
    });
    const share = await mountShare();
    act(() => share.current().handleFileScopeChange('a.txt', false));
    await flush();

    expect(share.notices).not.toContain(SCOPE_SAVE_ERROR_LABEL);
    expect(share.current().preview).toBeNull();
    expect(share.current().previewFailed).toBe(true);
    expect(share.current().scopeNotice).toBe(SCOPE_SAVE_UNREAD_LABEL);
    expect(saves(invoke)).toBe(1);
  });

  it('writes nothing from unconfirmed selections, even on a publish retry, until a read replaces them', async () => {
    const { invoke, store } = stubWindow('local', {
      'core.publication.fileScope.update': [UNKNOWN_OUTCOME],
      'core.publication.preview.get': [OK_PREVIEW, TIMED_OUT],
    });
    const share = await mountShare();
    act(() => share.current().handleFileScopeChange('a.txt', false));
    await flush();
    // A newer scope commits elsewhere while the dialog's selections are
    // only what it asked for.
    store.scope = newer;
    act(() => share.current().retryPublication());
    await flush();

    expect(store.scope).toEqual(newer);
    expect(saves(invoke)).toBe(1);
  });

  it('takes the selections from the newest read, never an older one', async () => {
    const own = held();
    const { invoke, store } = stubWindow('local', {
      'core.publication.fileScope.update': [UNKNOWN_OUTCOME],
      // The save's own recovery read stays open; it read the scope earlier.
      'core.publication.preview.get': [OK_PREVIEW, own.step],
    });
    const share = await mountShare();
    act(() => share.current().handleFileScopeChange('a.txt', false));
    await flush();
    // A newer scope commits elsewhere, and a newer read settles it.
    store.scope = newer;
    act(() => share.current().refreshPreferredLayoutAfterShare());
    await flush();
    // Only now does the older read answer, with the scope it read before.
    act(() => own.answer({ ok: true, value: previewFor(older) }));
    await flush();

    expect(share.current().approvedExcludedPaths).toEqual(['a.txt', 'b.txt']);
    expect(share.current().preview?.approvedFileScope).toEqual(newer);
    expect(share.current().includedFilePaths).toEqual([]);
    expect(share.current().artifactBudgetUsed).toBe(1);
    // The next save is built from the newer selections.
    act(() => share.current().handleFileScopeChange('a.txt', true));
    await flush();
    expect(saves(invoke)).toBe(2);
    expect(lastSave(invoke).excludedPaths).toEqual(['b.txt']);
  });

  it('shows what core holds after a failed save that may have written, without rolling back', async () => {
    const { store } = stubWindow('local', {
      'core.publication.fileScope.update': [
        // The scope committed, then its layout pin failed.
        (request, write): Reply => {
          write(request.params);
          return refusal('internal', { kind: 'never' });
        },
      ],
    });
    const share = await mountShare();
    act(() => share.current().handleFileScopeChange('a.txt', false));
    await flush();

    expect(share.current().approvedExcludedPaths).toEqual(
      store.scope.excludedPaths,
    );
    expect(share.current().approvedExcludedPaths).toEqual(['a.txt']);
    expect(share.current().scopeNotice).toBe(SCOPE_SAVE_ERROR_LABEL);
  });

  it('still says a refused save failed, and hides the scope, when it cannot be read again', async () => {
    const { invoke } = stubWindow('local', {
      'core.publication.fileScope.update': [
        refusal('invalid_argument', { kind: 'never' }),
      ],
      'core.publication.preview.get': [OK_PREVIEW, TIMED_OUT],
    });
    const share = await mountShare();
    act(() => share.current().handleFileScopeChange('a.txt', false));
    await flush();

    expect(share.current().scopeNotice).toBe(SCOPE_SAVE_ERROR_LABEL);
    expect(share.notices).not.toContain(SCOPE_SAVE_UNREAD_LABEL);
    expect(share.current().preview).toBeNull();
    expect(saves(invoke)).toBe(1);
  });

  it('says it could not confirm a save whose reply arrived but would not parse', async () => {
    const { invoke } = stubWindow('local', {
      'core.publication.fileScope.update': [{ ok: true, value: { nope: 1 } }],
    });
    const share = await mountShare();
    act(() => share.current().handleFileScopeChange('a.txt', false));
    await flush();

    expect(share.current().scopeNotice).toBe(SCOPE_SAVE_UNCONFIRMED_LABEL);
    expect(saves(invoke)).toBe(1);
    expect(reads(invoke)).toBe(2);
  });

  // A guard: writes block after a lost save, but only for the owner whose
  // save was lost.
  it("lets a previous owner's late lost save leave the new owner's selections writable", async () => {
    let answerSave: (reply: Reply) => void = () => undefined;
    const { invoke } = stubWindow('local', {
      'core.publication.fileScope.update': [
        (): Promise<Reply> =>
          new Promise((resolve) => {
            answerSave = resolve;
          }),
      ],
    });
    const share = await mountShare();
    act(() => share.current().handleFileScopeChange('a.txt', false));
    await flush();
    // The dialog moves to another owner while the first save is in flight,
    // and the new owner's preview settles its selections.
    await share.switchOwner('00000000-0000-4000-8000-00000000b002');
    act(() => answerSave(UNKNOWN_OUTCOME));
    await flush();
    act(() => share.current().handleFileScopeChange('b.txt', false));
    await flush();

    expect(saves(invoke)).toBe(2);
    expect(share.notices).not.toContain(SCOPE_SAVE_UNCONFIRMED_LABEL);
  });

  const OTHER_ORG = '00000000-0000-4000-8000-00000000b002';

  it('reports a lost save from the newest read when its own failing read is overtaken', async () => {
    const own = held();
    stubWindow('local', {
      'core.publication.fileScope.update': [UNKNOWN_OUTCOME],
      'core.publication.preview.get': [OK_PREVIEW, own.step],
    });
    const share = await mountShare();
    act(() => share.current().handleFileScopeChange('a.txt', false));
    await flush();
    // A newer read starts and settles the scope.
    act(() => share.current().refreshPreferredLayoutAfterShare());
    await flush();
    act(() => own.answer(TIMED_OUT));
    await flush();

    expect(share.notices).not.toContain(SCOPE_SAVE_UNREAD_LABEL);
    expect(share.current().scopeNotice).toBe(SCOPE_SAVE_UNCONFIRMED_LABEL);
    expect(share.current().preview).not.toBeNull();
  });

  it('reports a lost save as unread when the newest read fails, though its own read succeeded', async () => {
    const own = held();
    stubWindow('local', {
      'core.publication.fileScope.update': [UNKNOWN_OUTCOME],
      'core.publication.preview.get': [OK_PREVIEW, own.step, TIMED_OUT],
    });
    const share = await mountShare();
    act(() => share.current().handleFileScopeChange('a.txt', false));
    await flush();
    act(() => share.current().refreshPreferredLayoutAfterShare());
    await flush();
    act(() => own.answer(OK_PREVIEW));
    await flush();

    expect(share.current().scopeNotice).toBe(SCOPE_SAVE_UNREAD_LABEL);
    expect(share.current().preview).toBeNull();
  });

  // A guard: a lost save's notice belongs to its own target.
  it("never shows a lost save's notice over a different target", async () => {
    const own = held();
    stubWindow('local', {
      'core.publication.fileScope.update': [UNKNOWN_OUTCOME],
      'core.publication.preview.get': [OK_PREVIEW, own.step],
    });
    const share = await mountShare();
    act(() => share.current().handleFileScopeChange('a.txt', false));
    await flush();
    await share.switchOwner(OTHER_ORG);
    act(() => own.answer(OK_PREVIEW));
    await flush();

    expect(share.notices).not.toContain(SCOPE_SAVE_UNCONFIRMED_LABEL);
    expect(share.current().preview).not.toBeNull();
  });

  it("drops an earlier owner's recovery warning when the owner changes without a reset", async () => {
    const { invoke, store } = stubWindow('local', {
      'core.publication.fileScope.update': [UNKNOWN_OUTCOME],
      'core.publication.preview.get': [OK_PREVIEW, TIMED_OUT],
    });
    const share = await mountShare();
    act(() => share.current().handleFileScopeChange('a.txt', false));
    await flush();
    expect(share.current().scopeNotice).toBe(SCOPE_SAVE_UNREAD_LABEL);
    store.scope = newer;
    await share.switchOwnerInPlace(OTHER_ORG);

    expect(share.current().scopeNotice).toBeNull();
    expect(share.current().preview?.approvedFileScope).toEqual(newer);
    expect(share.current().approvedExcludedPaths).toEqual(['a.txt', 'b.txt']);
    expect(saves(invoke)).toBe(1);
  });

  // A guard: a re-render with the same owner and token resets nothing.
  it('keeps the settled scope across a re-render with the same owner', async () => {
    const { invoke } = stubWindow('local', {});
    const share = await mountShare();
    await share.rerender();
    await share.rerender();

    expect(reads(invoke)).toBe(1);
    expect(share.current().preview).not.toBeNull();
    expect(share.current().retryBlocked).toBe(false);
  });

  it("keeps a newer target's save busy when an older target's save settles", async () => {
    const first = held();
    const second = held();
    stubWindow('local', {
      'core.publication.fileScope.update': [first.step, second.step],
    });
    const share = await mountShare();
    act(() => share.current().handleFileScopeChange('a.txt', false));
    await flush();
    // Another worktree: one on the same worktree waits for the first save.
    await share.switchWorktree(OTHER_WORKTREE);
    act(() => share.current().handleFileScopeChange('b.txt', false));
    await flush();
    act(() => first.answer(UNKNOWN_OUTCOME));
    await flush();

    expect(share.current().fileScopeSaving).toBe(true);
    act(() => second.answer(UNKNOWN_OUTCOME));
    await flush();
  });

  /*
   * A retarget to another worktree of the same owner resets the dialog as an
   * owner change does: no answer for the earlier worktree reaches the new one.
   */
  const OTHER_WORKTREE = 'wt-b';
  const B_SCOPE = { includedPaths: [], excludedPaths: ['b.txt'] };
  const A_SCOPE = { includedPaths: [], excludedPaths: ['a.txt'] };
  const readsOf = (
    invoke: jest.Mock<Promise<Reply>, [RelayRequest]>,
    worktreeId: string,
  ): number =>
    invoke.mock.calls.filter(
      ([request]) =>
        request.method === 'core.publication.preview.get' &&
        request.params.worktreeId === worktreeId,
    ).length;

  it("never applies an earlier worktree's lost save to the worktree the dialog moved to", async () => {
    const save = held();
    const { invoke, store } = stubWindow('local', {
      'core.publication.fileScope.update': [save.step],
    });
    const share = await mountShare();
    act(() => share.current().handleFileScopeChange('a.txt', false));
    await flush();
    store.scope = B_SCOPE;
    await share.switchWorktree(OTHER_WORKTREE);
    store.scope = A_SCOPE;
    act(() => save.answer(UNKNOWN_OUTCOME));
    await flush();

    expect(readsOf(invoke, TARGET.worktreeId)).toBe(1);
    expect(share.current().approvedExcludedPaths).toEqual(['b.txt']);
    expect(share.current().preview?.approvedFileScope).toEqual(B_SCOPE);
    expect(share.notices).not.toContain(SCOPE_SAVE_UNCONFIRMED_LABEL);
  });

  it("never applies an earlier worktree's confirmed save to the worktree the dialog moved to", async () => {
    const save = held();
    const { store } = stubWindow('local', {
      'core.publication.fileScope.update': [save.step],
    });
    const share = await mountShare();
    act(() => share.current().handleFileScopeChange('a.txt', false));
    await flush();
    store.scope = B_SCOPE;
    await share.switchWorktree(OTHER_WORKTREE);
    store.scope = A_SCOPE;
    act(() => save.answer({ ok: true, value: { fileScope: A_SCOPE } }));
    await flush();

    expect(share.current().approvedExcludedPaths).toEqual(['b.txt']);
    expect(share.current().preview?.approvedFileScope).toEqual(B_SCOPE);
  });

  it("never reports an earlier worktree's lost save, or applies its read, on the worktree the dialog moved to", async () => {
    const own = held();
    const { store } = stubWindow('local', {
      'core.publication.fileScope.update': [UNKNOWN_OUTCOME],
      'core.publication.preview.get': [OK_PREVIEW, own.step],
    });
    const share = await mountShare();
    act(() => share.current().handleFileScopeChange('a.txt', false));
    await flush();
    store.scope = B_SCOPE;
    await share.switchWorktree(OTHER_WORKTREE);
    act(() =>
      own.answer({
        ok: true,
        value: previewFor(A_SCOPE),
      }),
    );
    await flush();

    expect(share.notices).not.toContain(SCOPE_SAVE_UNCONFIRMED_LABEL);
    expect(share.current().approvedExcludedPaths).toEqual(['b.txt']);
    expect(share.current().preview?.approvedFileScope).toEqual(B_SCOPE);
  });

  /*
   * A save still in flight when the dialog leaves its target answers to no
   * one. A dialog for the same target and owner, after an A to B to A
   * retarget or a reopen, reads only once that save settles, so it never
   * settles its selections from the scope the save replaces.
   */
  const commitOnRelease = (): { step: Step; release: () => void } => {
    let release: () => void = () => undefined;
    return {
      step: (request, write): Promise<Reply> =>
        new Promise((resolve) => {
          release = (): void =>
            resolve({ ok: true, value: write(request.params) });
        }),
      release: () => release(),
    };
  };

  it('reads the scope again only after a save the dialog left behind for the same target settles', async () => {
    const save = commitOnRelease();
    const { invoke } = stubWindow('local', {
      'core.publication.fileScope.update': [save.step],
    });
    const share = await mountShare();
    act(() => share.current().handleFileScopeChange('a.txt', false));
    await flush();
    await share.switchWorktree(OTHER_WORKTREE);
    await share.switchWorktree(TARGET.worktreeId);

    // Loading until the save settles, so nothing is editable yet.
    expect(share.current().preview).toBeNull();
    act(() => save.release());
    await flush();
    act(() => share.current().handleFileScopeChange('b.txt', false));
    await flush();

    expect(lastSave(invoke).excludedPaths).toEqual(['a.txt', 'b.txt']);
  });

  it("reads after the relay deadline when a remote window's save never answers", async () => {
    let fail: (error: Error) => void = () => undefined;
    const { preview } = stubWindow(
      'remote',
      {},
      {
        saveFileScope: (): Promise<never> =>
          new Promise((_resolve, reject) => {
            fail = reject;
          }),
      },
    );
    const timers = jest.spyOn(globalThis, 'setTimeout');
    const share = await mountShare();
    act(() => share.current().handleFileScopeChange('a.txt', false));
    await flush();
    await share.switchWorktree(OTHER_WORKTREE);
    await share.switchWorktree(TARGET.worktreeId);
    // Settled at the end either way, so no save stays in flight for later cases.
    try {
      expect(share.current().preview).toBeNull();
      const [deadline] =
        timers.mock.calls.find(
          ([, ms]) => ms === CANOPY_CORE_RELAY_DEADLINE_MS,
        ) ?? [];
      timers.mockRestore();
      if (typeof deadline === 'function') act(() => deadline());
      await flush();

      expect(share.current().preview).not.toBeNull();
      expect(preview).toHaveBeenCalledTimes(3);
    } finally {
      act(() => fail(new Error('The save did not finish.')));
      await flush();
    }
  });

  // A guard: the deadline only bounds the wait. A save that answers before it
  // is still awaited, and the read shows the scope it saved.
  it('waits for a save that answers before the deadline, not for the timer', async () => {
    const save = commitOnRelease();
    stubWindow('local', { 'core.publication.fileScope.update': [save.step] });
    const timers = jest.spyOn(globalThis, 'setTimeout');
    const cleared = jest.spyOn(globalThis, 'clearTimeout');
    const share = await mountShare();
    act(() => share.current().handleFileScopeChange('a.txt', false));
    await flush();
    await share.switchWorktree(OTHER_WORKTREE);
    await share.switchWorktree(TARGET.worktreeId);
    const deadlines = timers.mock.results.filter(
      (_result, index) =>
        timers.mock.calls[index]?.[1] === CANOPY_CORE_RELAY_DEADLINE_MS,
    );
    timers.mockRestore();
    const waiting = share.current().preview;
    act(() => save.release());
    await flush();
    const clearedTimers = cleared.mock.calls.map(([timer]) => timer);
    cleared.mockRestore();

    expect(waiting).toBeNull();
    expect(deadlines).toHaveLength(1);

    expect(share.current().preview?.approvedFileScope).toEqual({
      includedPaths: [],
      excludedPaths: ['a.txt'],
    });
    expect(clearedTimers).toContain(deadlines[0]?.value);
  });

  /*
   * The store keeps one scope per worktree, whoever shares it, so a dialog
   * for the same worktree under another owner waits too, whether the owner
   * changed in place or with a reset.
   */
  for (const move of ['switchOwnerInPlace', 'switchOwner'] as const) {
    it(`waits for a save an earlier owner left in flight on the same worktree (${move})`, async () => {
      const save = commitOnRelease();
      const { invoke } = stubWindow('local', {
        'core.publication.fileScope.update': [save.step],
      });
      const share = await mountShare();
      act(() => share.current().handleFileScopeChange('a.txt', false));
      await flush();
      await share[move](OTHER_ORG);
      const waiting = share.current().preview;
      act(() => save.release());
      await flush();
      act(() => share.current().handleFileScopeChange('b.txt', false));
      await flush();

      expect(waiting).toBeNull();
      expect(lastSave(invoke).excludedPaths).toEqual(['a.txt', 'b.txt']);
    });
  }

  it('sends no read for a dialog that moved on while it waited for a save', async () => {
    const save = commitOnRelease();
    const { invoke } = stubWindow('local', {
      'core.publication.fileScope.update': [save.step],
    });
    const share = await mountShare();
    act(() => share.current().handleFileScopeChange('a.txt', false));
    await flush();
    await share.switchWorktree(OTHER_WORKTREE);
    // A's read waits for the save, and the dialog moves on before it settles.
    await share.switchWorktree(TARGET.worktreeId);
    await share.switchWorktree(OTHER_WORKTREE);
    act(() => save.release());
    await flush();

    expect(readsOf(invoke, TARGET.worktreeId)).toBe(1);
  });

  // A guard: another worktree's dialog doesn't wait on that save.
  it('reads at once for another worktree while a save is in flight', async () => {
    const save = commitOnRelease();
    const { invoke } = stubWindow('local', {
      'core.publication.fileScope.update': [save.step],
    });
    const share = await mountShare();
    act(() => share.current().handleFileScopeChange('a.txt', false));
    await flush();
    await share.switchWorktree(OTHER_WORKTREE);
    expect(readsOf(invoke, OTHER_WORKTREE)).toBe(1);
    expect(share.current().preview).not.toBeNull();

    act(() => save.release());
    await flush();
  });

  it("never shows an earlier worktree's recovery warning on the worktree the dialog moved to", async () => {
    const { store } = stubWindow('local', {
      'core.publication.fileScope.update': [UNKNOWN_OUTCOME],
      'core.publication.preview.get': [OK_PREVIEW, TIMED_OUT],
    });
    const share = await mountShare();
    act(() => share.current().handleFileScopeChange('a.txt', false));
    await flush();
    expect(share.dialogError()).toBe(SCOPE_SAVE_UNREAD_LABEL);
    store.scope = B_SCOPE;
    await share.switchWorktree(OTHER_WORKTREE);

    expect(share.dialogError()).toBeNull();
  });

  it('keeps a revocation failure on screen when a committed save is read again', async () => {
    const own = held();
    stubWindow('local', {
      'core.publication.fileScope.update': [
        (request, write): Reply => {
          write(request.params);
          return COMMITTED_TOO_LARGE;
        },
      ],
      'core.publication.preview.get': [OK_PREVIEW, own.step],
    });
    const share = await mountShare();
    act(() => share.current().handleFileScopeChange('a.txt', false));
    await flush();
    // Removing a teammate fails while the save's read is in flight.
    share.showInlineError(REVOKE_ERROR_LABEL);
    act(() =>
      own.answer({
        ok: true,
        value: previewFor({ includedPaths: [], excludedPaths: ['a.txt'] }),
      }),
    );
    await flush();

    expect(share.dialogError()).toBe(REVOKE_ERROR_LABEL);
  });

  it('writes nothing before the first read settles the selections, and reads again instead', async () => {
    const { invoke } = stubWindow('local', {
      'core.publication.preview.get': [TIMED_OUT],
    });
    const share = await mountShare();
    act(() => share.current().retryPublication());
    await flush();

    expect(saves(invoke)).toBe(0);
    expect(reads(invoke)).toBe(2);
    expect(share.current().preview).not.toBeNull();
    // A read could run, so the retry stays available.
    expect(share.current().retryBlocked).toBe(false);
  });

  it('blocks the publish retry, with nothing written or read, while no read can settle the scope', async () => {
    const { invoke } = stubWindow('local', {});
    const share = await mountShare(jest.fn(), { eligible: false });

    expect(share.current().retryBlocked).toBe(true);
    act(() => share.current().retryPublication());
    await flush();
    expect(saves(invoke)).toBe(0);
    expect(reads(invoke)).toBe(0);
  });

  it('takes a read that follows a confirmed save over the save reply', async () => {
    const { store } = stubWindow('local', {
      'core.publication.preview.get': [
        OK_PREVIEW,
        // Another writer commits between the save reply and this read.
        (): Reply => {
          store.scope = newer;
          return { ok: true, value: previewFor(newer) };
        },
      ],
    });
    const share = await mountShare();
    act(() => share.current().handleFileScopeChange('a.txt', false));
    await flush();

    expect(share.current().approvedExcludedPaths).toEqual(['a.txt', 'b.txt']);
    expect(share.current().preview?.approvedFileScope).toEqual(newer);
  });

  // A guard: the dialog reports a lost save only after its one read, so a
  // newer read overtaking that read must not swallow the report.
  it('still reports a lost save when a newer read overtakes its own', async () => {
    let answerOwnRead: (reply: Reply) => void = () => undefined;
    const { invoke, store } = stubWindow('local', {
      'core.publication.fileScope.update': [UNKNOWN_OUTCOME],
      'core.publication.preview.get': [
        OK_PREVIEW,
        // The save's own read stays open while a newer one is started.
        (): Promise<Reply> =>
          new Promise((resolve) => {
            answerOwnRead = resolve;
          }),
      ],
    });
    const share = await mountShare();
    act(() => share.current().handleFileScopeChange('a.txt', false));
    await flush();
    // A link created while the save runs refreshes the unpinned layout,
    // which starts a newer read and writes nothing. That read sees a newer
    // scope; the save's own read answers later with an older one.
    store.scope = newer;
    act(() => share.current().refreshPreferredLayoutAfterShare());
    await flush();
    act(() =>
      answerOwnRead({
        ok: true,
        value: previewFor(older),
      }),
    );
    await flush();

    expect(share.current().scopeNotice).toBe(SCOPE_SAVE_UNCONFIRMED_LABEL);
    expect(saves(invoke)).toBe(1);
    expect(reads(invoke)).toBe(3);
    expect(share.current().preview?.approvedFileScope).toEqual(newer);
    expect(share.current().approvedExcludedPaths).toEqual(['a.txt', 'b.txt']);
  });

  it('never re-sends a save the relay turned away busy, so a scope saved elsewhere meanwhile keeps its exclusions', async () => {
    const { invoke, store } = stubWindow('local', {
      'core.publication.fileScope.update': [
        // Turned away before dispatch; another window then saves a newer scope.
        (): Reply => {
          store.scope = newer;
          return BUSY;
        },
      ],
    });
    const share = await mountShare();
    act(() => share.current().handleFileScopeChange('a.txt', false));
    // Outlast the busy back-off (50, 150 and 400 ms) a re-send would take.
    await act(() => new Promise((resolve) => setTimeout(resolve, 700)));
    await flush();

    expect(saves(invoke)).toBe(1);
    expect(store.scope).toEqual(newer);
    expect(reads(invoke)).toBe(2);
    expect(share.current().approvedExcludedPaths).toEqual(['a.txt', 'b.txt']);
    expect(share.current().scopeNotice).toBe(SCOPE_SAVE_ERROR_LABEL);
  });

  it("replaces the reopen warning with the save's own copy once a later read of the scope succeeds", async () => {
    const { invoke } = stubWindow('local', {
      'core.publication.fileScope.update': [UNKNOWN_OUTCOME],
      'core.publication.preview.get': [OK_PREVIEW, TIMED_OUT],
    });
    const share = await mountShare();
    act(() => share.current().handleFileScopeChange('a.txt', false));
    await flush();
    expect(share.current().scopeNotice).toBe(SCOPE_SAVE_UNREAD_LABEL);
    // The publish retry reads the scope again, and this read succeeds.
    act(() => share.current().retryPublication());
    await flush();

    expect(share.current().scopeNotice).toBe(SCOPE_SAVE_UNCONFIRMED_LABEL);
    expect(share.current().preview).not.toBeNull();
    expect(share.current().previewFailed).toBe(false);
    expect(share.current().approvedExcludedPaths).toBeUndefined();
    expect(saves(invoke)).toBe(1);
  });

  it("clears an earlier failed read once a save's own read succeeds", async () => {
    stubWindow('local', {
      'core.publication.preview.get': [OK_PREVIEW, TIMED_OUT],
    });
    const share = await mountShare();
    // A newer read fails; the selections it found settled stay editable.
    act(() => share.current().refreshPreferredLayoutAfterShare());
    await flush();
    expect(share.current().previewFailed).toBe(true);
    act(() => share.current().handleFileScopeChange('a.txt', false));
    await flush();

    expect(share.current().preview).not.toBeNull();
    expect(share.current().previewFailed).toBe(false);
    expect(share.current().previewTimedOut).toBe(false);
  });

  it('reads a committed save whose reply is too large again, without saving again', async () => {
    const { invoke, saveFileScope } = stubWindow('local', {
      // Core commits the save; only its reply is too large to cross.
      'core.publication.fileScope.update': [
        (request, write): Reply => {
          write(request.params);
          return COMMITTED_TOO_LARGE;
        },
      ],
    });
    const share = await mountShare();
    act(() => share.current().handleFileScopeChange('a.txt', false));
    await flush();

    expect(methods(invoke)).toEqual([
      'core.publication.preview.get',
      'core.publication.fileScope.update',
      'core.publication.preview.get',
    ]);
    expect(saveFileScope).not.toHaveBeenCalled();
    expect(share.current().approvedExcludedPaths).toEqual(['a.txt']);
    expect(share.notices.every((notice) => notice === null)).toBe(true);
  });
});
