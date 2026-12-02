/** @jest-environment jsdom */
/**
 * CAN-6501 PR 7b: the main window's recipient reads go through
 * core.sharedContainer on the renderer relay: the acceptance list (the
 * replicas store), a fork's provenance and a share's run status (their hooks).
 * A remote window, where the relay is blocked, keeps the shared-containers
 * channels, and only a reply too large for the relay falls back to a channel.
 * Every refusal still fails closed, as the channels did.
 */
import { act, type JSX } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { useSharedContainerReplicasStore } from '@/stores/sharedContainerReplicasStore';
import {
  useSharedContainerForkProvenance,
  type SharedContainerForkProvenanceState,
} from '@/components/shared-containers/useSharedContainerForkProvenance';
import {
  useSharedContainerRun,
  type SharedContainerRunState,
} from '@/components/shared-containers/useSharedContainerRun';

jest.mock('@canopy/desktop-instrumentation/client', () => ({
  reportClientAppError: jest.fn(),
}));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const PROJECT_ID = 'proj';
const WORKTREE_ID = 'wt';
const CONTAINER_ID = '00000000-0000-4000-8000-00000000c001';
const REVISION_ID = '00000000-0000-4000-8000-00000000e001';
const ORG_ID = '00000000-0000-4000-8000-00000000a001';
const AT = '2026-01-01T00:00:00.000Z';

const ACCEPTED = {
  containerIds: [CONTAINER_ID],
  records: {
    [CONTAINER_ID]: {
      organizationId: ORG_ID,
      access: 'organization',
      acceptedAt: AT,
    },
  },
};
const PROVENANCE = {
  sourceContainerId: CONTAINER_ID,
  sourceRevisionId: REVISION_ID,
  sourceRevisionCreatedAt: AT,
  sourceOwnerDisplayName: 'Example Publisher',
  organizationId: ORG_ID,
  forkedAt: AT,
};
// A readable share whose publisher didn't opt into run sharing.
const RUN_STATUS = {
  allowed: false,
  values: [],
  unsetRequiredEnv: [],
  runCopySizeBytes: '0',
  runCopyNeedsRefresh: false,
  hasRunningProcesses: false,
};

type Reply =
  | { ok: true; value: unknown }
  | {
      ok: false;
      error: {
        kind: string;
        message: string;
        code?: string;
        retry: { kind: string; resource?: string };
      };
    };
const refusal = (
  kind: string,
  retry: { kind: string; resource?: string },
  code?: string,
): Reply => ({
  ok: false,
  error: { kind, message: `${kind} refusal`, ...(code ? { code } : {}), retry },
});
const TOO_LARGE = refusal('resource_exhausted', {
  kind: 'after_refresh',
  resource: 'reply',
});
const TIMED_OUT = refusal('deadline_exceeded', { kind: 'same_request' });
const NOT_ACCEPTED = refusal(
  'failed_precondition',
  { kind: 'after_refresh', resource: 'core.sharedContainer.acceptance.list' },
  'core.sharedContainer.notAccepted',
);
const BUSY = refusal('resource_exhausted', {
  kind: 'after_refresh',
  resource: 'relay',
});
const UNTRUSTED = refusal('permission_denied', { kind: 'never' });

interface RelayRequest {
  kind: string;
  method: string;
  params: Record<string, unknown>;
}

/** A relay answering each method with `reply`, and the channels beside it. */
function stubWindow(
  mode: 'local' | 'remote',
  replies: Partial<Record<string, Reply>>,
): {
  invoke: jest.Mock<Promise<Reply>, [RelayRequest]>;
  listAccepted: jest.Mock;
  readForkProvenance: jest.Mock;
  runStatus: jest.Mock;
} {
  const invoke = jest.fn(
    (request: RelayRequest): Promise<Reply> =>
      Promise.resolve(
        replies[request.method] ??
          refusal('capability_unavailable', { kind: 'never' }),
      ),
  );
  const listAccepted = jest.fn(() => Promise.resolve(ACCEPTED));
  const readForkProvenance = jest.fn(() => Promise.resolve(PROVENANCE));
  const runStatus = jest.fn(() => Promise.resolve(RUN_STATUS));
  Object.defineProperty(window, 'canopyCore', {
    configurable: true,
    value: { invoke },
  });
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      remoteControl: { getContext: () => ({ mode }) },
      sharedContainers: { listAccepted, readForkProvenance, runStatus },
    },
  });
  return { invoke, listAccepted, readForkProvenance, runStatus };
}

const requests = (
  invoke: jest.Mock<Promise<Reply>, [RelayRequest]>,
): RelayRequest[] => invoke.mock.calls.map(([request]) => request);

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

/** Renders `hook` once and answers its latest result. */
async function mountHook<T>(hook: () => T): Promise<() => T> {
  let latest: { value: T } | null = null;
  function Harness(): JSX.Element | null {
    latest = { value: hook() };
    return null;
  }
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() => root?.render(<Harness />));
  await flush();
  return (): T => {
    if (!latest) throw new Error('The hook did not render');
    return latest.value;
  };
}

const forkProvenance = (): Promise<() => SharedContainerForkProvenanceState> =>
  mountHook(() => useSharedContainerForkProvenance(PROJECT_ID, WORKTREE_ID));
const runState = (): Promise<() => SharedContainerRunState> =>
  mountHook(() =>
    useSharedContainerRun({
      containerId: CONTAINER_ID,
      revisionId: REVISION_ID,
      featureEnabled: true,
    }),
  );
const loadAccepted = async (): Promise<
  ReturnType<typeof useSharedContainerReplicasStore.getState>
> => {
  await act(() => useSharedContainerReplicasStore.getState().loadAccepted());
  return useSharedContainerReplicasStore.getState();
};

describe("the main window's recipient reads on core.sharedContainer (CAN-6501 PR 7b)", () => {
  it('lists accepted shares through acceptance.list on the relay, not the channel', async () => {
    const { invoke, listAccepted } = stubWindow('local', {
      'core.sharedContainer.acceptance.list': { ok: true, value: ACCEPTED },
    });
    const store = await loadAccepted();

    expect(requests(invoke)).toEqual([
      {
        kind: 'request',
        method: 'core.sharedContainer.acceptance.list',
        params: {},
      },
    ]);
    expect(listAccepted).not.toHaveBeenCalled();
    expect(store.acceptedStatus).toBe('success');
    expect(store.acceptedIds).toEqual([CONTAINER_ID]);
    expect(store.acceptedRecords).toEqual(ACCEPTED.records);
  });

  it('reads a fork provenance through forkProvenance.get on the relay, unwrapped', async () => {
    const { invoke, readForkProvenance } = stubWindow('local', {
      'core.sharedContainer.forkProvenance.get': {
        ok: true,
        value: { provenance: PROVENANCE },
      },
    });
    const state = await forkProvenance();

    expect(requests(invoke)).toEqual([
      {
        kind: 'request',
        method: 'core.sharedContainer.forkProvenance.get',
        params: { projectId: PROJECT_ID, worktreeId: WORKTREE_ID },
      },
    ]);
    expect(readForkProvenance).not.toHaveBeenCalled();
    expect(state()).toEqual({ provenance: PROVENANCE, settled: true });
  });

  it('reads a run status through run.get on the relay', async () => {
    const { invoke, runStatus } = stubWindow('local', {
      'core.sharedContainer.run.get': { ok: true, value: RUN_STATUS },
    });
    const state = await runState();

    expect(requests(invoke)).toEqual([
      {
        kind: 'request',
        method: 'core.sharedContainer.run.get',
        params: { containerId: CONTAINER_ID, revisionId: REVISION_ID },
      },
    ]);
    expect(runStatus).not.toHaveBeenCalled();
    expect(state().availability).toBe('unpublished');
    expect(state().status).toEqual(RUN_STATUS);
  });

  it('keeps the channels in a remote window, which the relay does not serve', async () => {
    const { invoke, listAccepted, readForkProvenance, runStatus } = stubWindow(
      'remote',
      {},
    );
    const store = await loadAccepted();
    const provenance = await forkProvenance();
    const run = await runState();

    expect(invoke).not.toHaveBeenCalled();
    expect(listAccepted).toHaveBeenCalledTimes(1);
    expect(readForkProvenance).toHaveBeenCalledWith({
      projectId: PROJECT_ID,
      worktreeId: WORKTREE_ID,
    });
    expect(runStatus).toHaveBeenCalledWith({
      containerId: CONTAINER_ID,
      revisionId: REVISION_ID,
    });
    expect(store.acceptedIds).toEqual([CONTAINER_ID]);
    expect(provenance().provenance).toEqual(PROVENANCE);
    expect(run().availability).toBe('unpublished');
  });

  it('reads a reply too large for the relay over the channel, and nothing else', async () => {
    const { listAccepted, readForkProvenance, runStatus } = stubWindow(
      'local',
      {
        'core.sharedContainer.acceptance.list': TOO_LARGE,
        'core.sharedContainer.forkProvenance.get': TOO_LARGE,
        'core.sharedContainer.run.get': TOO_LARGE,
      },
    );
    const store = await loadAccepted();
    const provenance = await forkProvenance();
    const run = await runState();

    expect(listAccepted).toHaveBeenCalledTimes(1);
    expect(readForkProvenance).toHaveBeenCalledTimes(1);
    expect(runStatus).toHaveBeenCalledTimes(1);
    expect(store.acceptedIds).toEqual([CONTAINER_ID]);
    expect(provenance().provenance).toEqual(PROVENANCE);
    expect(run().availability).toBe('unpublished');
  });

  // The acceptance list and the provenance fail closed with no channel read:
  // neither failure tears anything down.
  it('fails closed on an acceptance list or provenance past the deadline, and never reads the channel', async () => {
    const { listAccepted, readForkProvenance } = stubWindow('local', {
      'core.sharedContainer.acceptance.list': TIMED_OUT,
      'core.sharedContainer.forkProvenance.get': TIMED_OUT,
    });
    const store = await loadAccepted();
    const provenance = await forkProvenance();

    expect(store.acceptedStatus).toBe('error');
    expect(store.acceptedIds).toEqual([]);
    expect(provenance()).toEqual({ provenance: null, settled: true });
    expect(listAccepted).not.toHaveBeenCalled();
    expect(readForkProvenance).not.toHaveBeenCalled();
  });

  /*
   * A list read that an accept overtook answers the state from before it, so
   * it reads again, once, instead of overwriting (or, failing, clearing) the
   * accept; a burst of accepts can't make it loop.
   */
  describe('an acceptance list read that an accept overtook', () => {
    const OTHER_ID = '00000000-0000-4000-8000-00000000c002';
    const RECORD = ACCEPTED.records[CONTAINER_ID];

    function stubOvertakenReads(): {
      invoke: jest.Mock<Promise<Reply>, [RelayRequest]>;
      answerRead: Array<(reply: Reply) => void>;
    } {
      const { invoke } = stubWindow('local', {});
      Object.assign(window.api.sharedContainers, {
        accept: jest.fn(() => Promise.resolve({ record: RECORD })),
      });
      const answerRead: Array<(reply: Reply) => void> = [];
      invoke.mockImplementation(
        () => new Promise<Reply>((resolve) => answerRead.push(resolve)),
      );
      useSharedContainerReplicasStore.setState({
        acceptedIds: [],
        acceptedRecords: {},
      });
      return { invoke, answerRead };
    }
    const accept = (containerId: string): Promise<void> =>
      act(() =>
        useSharedContainerReplicasStore.getState().acceptContainer({
          containerId,
          organizationId: ORG_ID,
          access: 'organization',
          shouldOpen: () => false,
        }),
      );

    it('reads again instead of clearing the accept when it fails', async () => {
      const { invoke, answerRead } = stubOvertakenReads();
      const loading = useSharedContainerReplicasStore.getState().loadAccepted();
      await flush();
      await accept(CONTAINER_ID);
      answerRead[0]?.(TIMED_OUT);
      await flush();
      answerRead[1]?.({ ok: true, value: ACCEPTED });
      await act(() => loading);

      const store = useSharedContainerReplicasStore.getState();
      expect(requests(invoke)).toHaveLength(2);
      expect(store.acceptedStatus).toBe('success');
      expect(store.acceptedIds).toEqual([CONTAINER_ID]);
      expect(store.acceptedRecords).toEqual(ACCEPTED.records);
    });

    it('reads again only once, and keeps the local accepts when the re-read is overtaken too', async () => {
      const { invoke, answerRead } = stubOvertakenReads();
      const loading = useSharedContainerReplicasStore.getState().loadAccepted();
      await flush();
      await accept(CONTAINER_ID);
      answerRead[0]?.(TIMED_OUT);
      await flush();
      await accept(OTHER_ID);
      answerRead[1]?.(TIMED_OUT);
      await act(() => loading);

      const store = useSharedContainerReplicasStore.getState();
      expect(requests(invoke)).toHaveLength(2);
      expect(store.acceptedStatus).toBe('error');
      expect(store.acceptedIds).toEqual([CONTAINER_ID, OTHER_ID]);
    });
  });

  /*
   * The run hook reads any failure as Run unsupported, which tears down the
   * share's live terminals, so every relay failure on run.get re-reads over
   * the channel, as develop did. A refusal core really gives is given again
   * there, and still shows no Run option and no error.
   */
  it('reads a refused run status again over the channel, whose refusal still shows no Run option', async () => {
    const { runStatus } = stubWindow('local', {
      'core.sharedContainer.run.get': NOT_ACCEPTED,
    });
    runStatus.mockRejectedValue(new Error('Shared container is not accepted.'));
    const run = await runState();

    expect(runStatus).toHaveBeenCalledTimes(1);
    expect(run().availability).toBe('unsupported');
    expect(run().error).toBeNull();
  });

  // The relay refuses an untrusted renderer; so does the channel, whose
  // handler derives its caller from the IPC sender.
  it("reads an untrusted renderer's run status over the channel, which refuses it too", async () => {
    const { runStatus } = stubWindow('local', {
      'core.sharedContainer.run.get': UNTRUSTED,
    });
    runStatus.mockRejectedValue(new Error('Untrusted desktop IPC sender.'));
    const run = await runState();

    expect(runStatus).toHaveBeenCalledTimes(1);
    expect(run().availability).toBe('unsupported');
    expect(run().status).toBeNull();
  });

  it('reads a run status over the channel when the relay stays busy past its back-off', async () => {
    const { invoke, runStatus } = stubWindow('local', {
      'core.sharedContainer.run.get': BUSY,
    });
    const run = await runState();
    // The relay's busy back-off waits 50, 150 and 400 ms.
    await act(() => new Promise((resolve) => setTimeout(resolve, 700)));
    await flush();

    expect(invoke).toHaveBeenCalledTimes(4);
    expect(runStatus).toHaveBeenCalledTimes(1);
    expect(run().availability).toBe('unpublished');
    expect(run().status).toEqual(RUN_STATUS);
  });

  // A run copy can take longer than the relay's 30 s deadline to measure, and
  // the channel has none.
  it('falls back to the channel past the deadline', async () => {
    const { runStatus } = stubWindow('local', {
      'core.sharedContainer.run.get': TIMED_OUT,
    });
    const run = await runState();

    expect(runStatus).toHaveBeenCalledWith({
      containerId: CONTAINER_ID,
      revisionId: REVISION_ID,
    });
    expect(run().availability).toBe('unpublished');
    expect(run().status).toEqual(RUN_STATUS);
  });
});
