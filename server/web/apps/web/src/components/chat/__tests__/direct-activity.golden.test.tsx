/** @jest-environment jsdom */
import { act, useEffect, useMemo } from 'react';
import { createRoot } from 'react-dom/client';
import { REMOTE_IPC_CHANNELS } from '@canopy/protocol/remote-control/channels';
import { createDirectControlClient } from '@/lib/remote-control-direct/client';
import { DIRECT_PROTOCOL_VERSION as v } from '@/lib/remote-control-direct/protocol';
import { writeDirectSelection } from '@/lib/remote-control-direct/selection-store';
import { activityPanelHasContent } from '@canopy/ui-app';
import { createDirectRemoteChild } from '@/lib/canopy-client/direct-remote-child';
import { alignShellToSessionViewModel } from '@/lib/canopy-client/shell-view-model';
import { emptyRemoteControlShellState } from '@/components/remote-control/remote-control-types';
import { useRemoteControlStateRequest } from '@/components/remote-control/use-remote-control-state-request';
import { useRemoteControlTargetSelection } from '@/components/remote-control/use-remote-control-target-selection';
import type { RemoteControlSidebarTarget } from '@/components/remote-control/remote-control-target-types';
import { CHAT_SHELL_SESSION_ID } from '../chat-session-key';
import { DirectRemoteControlProvider } from '../direct-remote-control-provider';
import { useDirectActivityProjection } from '../use-direct-activity-projection';

const target = { workspaceLocalId: 'project', worktreeLocalId: 'tree' };
const second = { ...target, worktreeLocalId: 'second' };
const recentTrees = [
  second,
  { ...target, worktreeLocalId: 'third' },
  { ...target, worktreeLocalId: 'fourth' },
  { ...target, worktreeLocalId: 'fifth' },
];
const other = { ...target, worktreeLocalId: 'other' };
const accountKey = 'account';
const computerA = 'A'.repeat(22);
const computerB = 'B'.repeat(22);
const sections = ['plans', 'hooks', 'pipeline-runs'];
const rows = {
  entities: [
    {
      entityType: 'plan',
      localId: 'plan',
      payload: { ...target, title: 'Release' },
    },
    {
      entityType: 'pipeline_run',
      localId: 'run',
      payload: { ...target, status: 'completed' },
    },
    {
      entityType: 'hook_run',
      localId: 'hook',
      payload: { ...target, hookKey: 'build', status: 'completed' },
    },
  ],
};

const advance = async (ms: number): Promise<void> => {
  await act(() => jest.advanceTimersByTimeAsync(ms));
};

let detach: () => void;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  localStorage.clear();
  writeDirectSelection(accountKey, null);
  jest.useFakeTimers();
  root = createRoot(document.createElement('div'));
});
afterEach(() => {
  act(() => root.unmount());
  detach();
  jest.useRealTimers();
});

function page() {
  const reads: string[] = [];
  const requests: { deviceId: string; target: unknown }[] = [];
  let receive: (message: unknown) => void = () => undefined;
  let changed: string | undefined;
  let workflowChanged: string | undefined;
  const client = createDirectControlClient({
    accountKey,
    authGeneration: 'session',
    port: {
      onMessage(listener) {
        receive = listener;
        return () => undefined;
      },
      postMessage(message) {
        if (
          message.type === 'invoke' &&
          message.channel === REMOTE_IPC_CHANNELS.worktreeActivityEntities
        ) {
          reads.push(message.id);
          requests.push({
            deviceId: message.deviceId,
            target: message.args[0],
          });
        }
        if (
          message.type === 'subscribe' &&
          message.channel === REMOTE_IPC_CHANNELS.trackedPlansUpdated
        )
          changed = message.id;
        if (
          message.type === 'subscribe' &&
          message.channel === REMOTE_IPC_CHANNELS.pipelinesExecutionEvent
        )
          workflowChanged = message.id;
      },
      sendsPrivately: () => true,
      close: () => undefined,
    },
  });
  receive({ v, type: 'attached', accountKey });
  detach = client.detach;
  const empty = emptyRemoteControlShellState('active');
  function shellFor(...trees: (typeof target)[]) {
    return {
      ...empty,
      workspaces: [{ localId: target.workspaceLocalId, name: 'Project' }],
      worktrees: trees.map(({ workspaceLocalId, worktreeLocalId }) => ({
        workspaceLocalId,
        localId: worktreeLocalId,
        branch: worktreeLocalId,
      })),
    };
  }
  const firstShell = shellFor(target, ...recentTrees);
  const secondShell = shellFor(other);
  let selected: RemoteControlSidebarTarget;
  let select: (next: RemoteControlSidebarTarget) => void;
  let requestWorktree: () => void;
  const issued: unknown[] = [];
  let visible: string[] = [];
  function Worktree({
    open = true,
    epoch = 1,
    ready = true,
    deviceId = computerA,
    extraScope,
    listed = open,
  }: {
    open?: boolean;
    epoch?: number;
    ready?: boolean;
    deviceId?: string;
    extraScope?: 'scripts' | 'pipelines' | 'worktree';
    listed?: boolean;
  }): null {
    const child = useMemo(() => {
      const transport = client.transport(deviceId);
      return createDirectRemoteChild({
        transport,
        appAdvisorTransport: transport,
        uploadFile: jest.fn(),
        settleSecretRequest: jest.fn(),
        subscribeConnectionStatus: () => () => undefined,
      });
    }, [deviceId]);
    const shell = !listed
      ? empty
      : deviceId === computerA
        ? firstShell
        : secondShell;
    const selection = useRemoteControlTargetSelection({
      sessionId: CHAT_SHELL_SESSION_ID,
      state: shell,
      commandsDisabled: !open,
      send: jest.fn(),
    });
    const current = selection.target;
    const activity = useDirectActivityProjection({
      base: open && ready && listed ? { ...shell } : null,
      selectedWorktree: current.kind === 'worktree' ? current : undefined,
      deviceId,
      child: ready ? child : null,
      open,
      epoch,
    });
    useRemoteControlStateRequest({
      target: current,
      activeTab: 'chat',
      sessionId: CHAT_SHELL_SESSION_ID,
      commandsDisabled: false,
      send: async (request) => {
        issued.push(request.target);
        activity.request('worktree', request.target);
        return { commandId: 'request', queuedWhileReconnecting: false };
      },
    });
    const { request } = activity;
    useEffect(() => {
      if (extraScope) request(extraScope, second, extraScope === 'worktree');
    }, [extraScope, request]);
    const snapshot = alignShellToSessionViewModel(
      activity.project(shell) ?? shell,
    );
    useEffect(() => {
      selected = current;
      select = selection.select;
      requestWorktree = () => request('worktree', target);
      visible =
        current.kind === 'worktree'
          ? sections.filter((id) =>
              activityPanelHasContent({ ...current, snapshot }, [id]),
            )
          : [];
    }, [current, request, selection.select, snapshot]);
    return null;
  }
  return {
    show: async (props: Parameters<typeof Worktree>[0] = {}) => {
      await act(async () =>
        root.render(
          <DirectRemoteControlProvider
            enabled
            accountKey={accountKey}
            authGeneration="session"
          >
            <Worktree {...props} />
          </DirectRemoteControlProvider>,
        ),
      );
    },
    sections: () => visible,
    selected: () => selected,
    select: async (tree: typeof target) =>
      act(async () => select({ kind: 'worktree', ...tree })),
    issued,
    reads,
    requests,
    requestWorktree: () =>
      act(() => {
        requestWorktree();
      }),
    workflowChange: () =>
      receive({
        v,
        type: 'push',
        id: workflowChanged,
        args: [{ type: 'execution.updated' }],
      }),
    reattach: async () =>
      act(async () => receive({ v, type: 'attached', accountKey })),
    answer: async (id: string, value: unknown = rows) =>
      act(async () => receive({ v, type: 'result', id, value })),
    change: () =>
      receive({
        v,
        type: 'push',
        id: changed,
        args: [
          {
            projectId: target.workspaceLocalId,
            worktreeId: target.worktreeLocalId,
          },
        ],
      }),
  };
}

it('shows finished activity when the connection owner reattaches during the first read', async () => {
  const tab = page();
  await tab.show();
  expect(tab.reads).toHaveLength(1);
  await tab.reattach();
  await advance(1_000);
  await tab.answer(tab.reads[1]);
  await advance(60_000);
  expect(tab.sections()).toEqual(sections);
  expect(tab.reads).toHaveLength(2);
});

it('loads a worktree opened before the direct client was ready and then stays idle', async () => {
  const tab = page();
  await tab.show({ ready: false });
  await tab.show();
  await tab.answer(tab.reads[0]);
  await advance(120_000);
  expect(tab.sections()).toEqual(sections);
  expect(tab.reads).toHaveLength(1);
});

it('recovers after the read deadline and ignores its late answer', async () => {
  const tab = page();
  await tab.show();
  await advance(29_999);
  expect(tab.reads).toHaveLength(1);
  await advance(1_001);
  await tab.answer(tab.reads[1]);
  await tab.answer(tab.reads[0], { entities: [] });
  expect(tab.sections()).toEqual(sections);
  expect(tab.reads).toHaveLength(2);
});

it('coalesces changes while reading and stops after success', async () => {
  const tab = page();
  await tab.show();
  for (let i = 0; i < 10; i++) tab.change();
  await advance(2_000);
  expect(tab.reads).toHaveLength(1);
  await tab.answer(tab.reads[0], { entities: [] });
  await tab.answer(tab.reads[1]);
  await advance(120_000);
  expect(tab.sections()).toEqual(sections);
  expect(tab.reads).toHaveLength(2);
});

it('backs off and stops asking an unavailable desktop', async () => {
  const tab = page();
  await tab.show();
  for (const [attempt, delay] of [1_000, 2_000, 4_000].entries()) {
    await tab.reattach();
    await advance(delay - 1);
    expect(tab.reads).toHaveLength(attempt + 1);
    await advance(1);
  }
  await tab.reattach();
  await advance(120_000);
  expect(tab.reads).toHaveLength(4);
});

it.each(['disconnect', 'unmount'])('stops recovery on %s', async (end) => {
  const tab = page();
  await tab.show();
  await tab.reattach();
  if (end === 'unmount') act(() => root.render(null));
  else await tab.show({ open: false });
  await advance(60_000);
  expect(tab.reads).toHaveLength(1);
});

it.each(['retry scheduled', 'answer pending'])(
  'reads once in the new session with an old %s',
  async (state) => {
    const tab = page();
    await tab.show();
    if (state === 'retry scheduled') await tab.reattach();
    await tab.show({ epoch: 2 });
    expect(tab.reads).toHaveLength(2);
    await tab.answer(tab.reads[1]);
    await tab.answer(tab.reads[0], { entities: [] });
    await advance(60_000);
    expect(tab.sections()).toEqual(sections);
    expect(tab.reads).toHaveLength(2);
  },
);

it('restores finished activity when the same worktree reconnects', async () => {
  const tab = page();
  await tab.show();
  await tab.answer(tab.reads[0]);
  expect(tab.sections()).toEqual(sections);
  await tab.show({ open: false });
  expect(tab.sections()).toEqual([]);
  await tab.show({ epoch: 2 });
  expect(tab.reads).toHaveLength(2);
  await tab.answer(tab.reads[1]);
  await advance(60_000);
  expect(tab.sections()).toEqual(sections);
  expect(tab.reads).toHaveLength(2);
});

it('restores each computer’s own worktree when switching without a new epoch', async () => {
  const tab = page();
  await tab.show();
  await tab.answer(tab.reads[0]);
  await tab.show({ deviceId: computerB });
  await advance(1_000);
  expect(tab.sections()).toEqual([]);
  await tab.answer(tab.reads[1], { entities: [] });
  await tab.show();
  await tab.answer(tab.reads[2]);
  await advance(60_000);
  const a = {
    deviceId: computerA,
    target: { projectId: 'project', worktreeId: 'tree' },
  };
  const b = {
    deviceId: computerB,
    target: { projectId: 'project', worktreeId: 'other' },
  };
  expect(tab.requests).toEqual([a, b, a]);
  expect(tab.sections()).toEqual(sections);
});

it.each<'scripts' | 'pipelines'>(['scripts', 'pipelines'])(
  'keeps the open worktree after a %s request elsewhere',
  async (extraScope) => {
    const tab = page();
    await tab.show({ extraScope });
    await tab.answer(tab.reads[0]);
    await tab.answer(tab.reads[1], { entities: [] });
    await tab.show({ open: false });
    await tab.show({ epoch: 2 });
    expect(tab.requests[2]?.target).toEqual({
      projectId: 'project',
      worktreeId: 'tree',
    });
    await tab.answer(tab.reads[2]);
    await advance(60_000);
    expect(tab.sections()).toEqual(sections);
    expect(tab.reads).toHaveLength(3);
  },
);

it('does not send an early worktree request to a different computer', async () => {
  const tab = page();
  await tab.show({ ready: false });
  await tab.show({ deviceId: computerB });
  await advance(1_000);
  expect(tab.requests).toEqual([
    {
      deviceId: computerB,
      target: { projectId: 'project', worktreeId: 'other' },
    },
  ]);
});

it('returns to the open worktree and its activity once the computer’s rows are back', async () => {
  writeDirectSelection(accountKey, { deviceId: computerA, name: 'Mac' });
  const tab = page();
  await tab.show();
  await tab.answer(tab.reads[0]);
  await tab.select(second);
  await advance(200);
  await tab.answer(tab.reads[1], { entities: [] });
  expect(tab.selected()).toMatchObject(second);
  await tab.show({ open: false });
  expect(tab.selected()).toEqual({ kind: 'empty' });
  await tab.show({ epoch: 2, listed: false });
  expect(tab.reads).toHaveLength(2);
  await tab.show({ epoch: 2 });
  expect(tab.selected()).toMatchObject(second);
  expect(tab.requests[2]?.target).toEqual({
    projectId: 'project',
    worktreeId: 'second',
  });
  await tab.answer(tab.reads[2], {
    entities: rows.entities.map((row) => ({
      ...row,
      payload: { ...row.payload, ...second },
    })),
  });
  await advance(60_000);
  expect(tab.sections()).toEqual(sections);
  expect(tab.reads).toHaveLength(3);
});

it('restores a revisited worktree even when the shell already requested it', async () => {
  const tab = page();
  await tab.show();
  await tab.answer(tab.reads[0]);
  await tab.select(second);
  await advance(200);
  await tab.answer(tab.reads[1], { entities: [] });
  await tab.select(target);
  await advance(200);
  expect(tab.issued).toEqual([target, second]);
  expect(tab.sections()).toEqual(sections);
  await tab.show({ open: false, listed: true });
  await tab.show({ epoch: 2 });
  expect(tab.requests[2]?.target).toEqual({
    projectId: 'project',
    worktreeId: 'tree',
  });
  await tab.answer(tab.reads[2]);
  await advance(60_000);
  expect(tab.sections()).toEqual(sections);
  expect(tab.reads).toHaveLength(3);
});

it('restores the worktree on screen after New task requested another worktree', async () => {
  const tab = page();
  await tab.show();
  await tab.answer(tab.reads[0]);
  await tab.show({ extraScope: 'worktree' });
  await tab.answer(tab.reads[1], { entities: [] });
  await tab.show();
  expect(tab.selected()).toMatchObject(target);
  await tab.show({ open: false });
  await tab.show({ epoch: 2 });
  expect(tab.requests[2]?.target).toEqual({
    projectId: 'project',
    worktreeId: 'tree',
  });
  await tab.answer(tab.reads[2]);
  await advance(60_000);
  expect(tab.sections()).toEqual(sections);
  expect(tab.reads).toHaveLength(3);
});

it('reads the selected tree once even when the normal request arrives later', async () => {
  const tab = page();
  await tab.show();
  await tab.answer(tab.reads[0]);
  await tab.select(second);
  expect(tab.issued).toEqual([target]);
  expect(tab.reads).toHaveLength(2);
  await tab.answer(tab.reads[1], {
    entities: rows.entities.map((row) => ({
      ...row,
      payload: { ...row.payload, ...second },
    })),
  });
  await advance(200);
  expect(tab.issued).toEqual([target, second]);
  await advance(60_000);
  expect(tab.sections()).toEqual(sections);
  expect(tab.reads).toHaveLength(2);
});

async function exhaustReads() {
  const tab = page();
  await tab.show();
  for (const delay of [1_000, 2_000, 4_000]) {
    await tab.reattach();
    await advance(delay);
  }
  await tab.reattach();
  await advance(60_000);
  expect(tab.reads).toHaveLength(4);
  expect(tab.sections()).toEqual([]);
  return tab;
}

it('reads again on return after retries run out but stays idle on overview updates', async () => {
  const tab = await exhaustReads();
  await tab.show();
  await advance(60_000);
  expect(tab.reads).toHaveLength(4);
  await tab.select(second);
  await advance(200);
  await tab.answer(tab.reads[4], { entities: [] });
  await tab.select(target);
  expect(tab.reads).toHaveLength(6);
  expect(tab.requests[5].target).toEqual({
    projectId: 'project',
    worktreeId: 'tree',
  });
  await tab.answer(tab.reads[5]);
  await advance(60_000);
  expect(tab.sections()).toEqual(sections);
  expect(tab.reads).toHaveLength(6);
});

it('reads again on a plain worktree request after retries run out', async () => {
  const tab = await exhaustReads();
  await tab.requestWorktree();
  expect(tab.reads).toHaveLength(5);
  await tab.answer(tab.reads[4]);
  await tab.requestWorktree();
  await advance(60_000);
  expect(tab.sections()).toEqual(sections);
  expect(tab.reads).toHaveLength(5);
});

it('refreshes an older worktree on return after a workflow event without IDs', async () => {
  const tab = page();
  await tab.show();
  await tab.answer(tab.reads[0], { entities: [] });
  for (const [index, tree] of recentTrees.entries()) {
    await tab.select(tree);
    await advance(200);
    await tab.answer(tab.reads[index + 1], { entities: [] });
  }
  expect(tab.reads).toHaveLength(5);
  tab.workflowChange();
  await advance(1_000);
  expect(tab.reads).toHaveLength(9);
  expect(
    new Set(tab.requests.slice(5).map((request) => request.target)),
  ).toEqual(
    new Set(
      recentTrees.map((tree) => ({
        projectId: 'project',
        worktreeId: tree.worktreeLocalId,
      })),
    ),
  );
  for (const id of tab.reads.slice(5)) await tab.answer(id, { entities: [] });
  await tab.select(target);
  expect(tab.reads).toHaveLength(10);
  expect(tab.requests[9].target).toEqual({
    projectId: 'project',
    worktreeId: 'tree',
  });
  await tab.answer(tab.reads[9]);
  await advance(60_000);
  expect(tab.sections()).toEqual(sections);
  expect(tab.reads).toHaveLength(10);
});
