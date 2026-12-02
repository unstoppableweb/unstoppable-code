/**
 * CAN-8632: a remote controller's tracked plan update or delete is held to
 * its pairing, as its sends and sidebar edits are. The real IPC handlers and
 * plan write functions run against a stand-in core dispatcher, so the test
 * sees whether the core write was issued.
 */
import { readErrorClassification } from '@canopy/protocol/app-errors/classification';

type Handler = (
  event: { sender: { id: number } },
  request: unknown,
) => Promise<unknown>;
const handlers = new Map<string, Handler>();
jest.mock('../register', () => ({
  registerIpcHandler: (channel: string, handler: Handler): void => {
    handlers.set(channel, handler);
  },
}));

let guard: (() => boolean) | undefined;
jest.mock('../../remote-control/host/bridge-window', () => ({
  remoteBridgeCommitGuard: (): (() => boolean) | undefined => guard,
}));
jest.mock('../../lib/read-only-scope', () => ({
  assertWritableScope: (): void => undefined,
}));
jest.mock('../../lib/window-send', () => ({ sendToWindow: jest.fn() }));
jest.mock('../../lib/dialog-window', () => ({
  showOpenDialogForEvent: jest.fn(),
}));
jest.mock('../../lib/plan-import', () => ({
  importTrackedPlanFromPath: jest.fn(),
}));
jest.mock('../../services/plans-service', () => ({
  saveTrackedPlanCommentsData: jest.fn(),
  shareTrackedPlanData: jest.fn(),
  unshareTrackedPlanData: jest.fn(),
}));
jest.mock('../../lib/shared-plan-sync', () => ({
  queueSharedPlanSync: jest.fn(),
  refreshSharedPlanFromServer: jest.fn(),
}));

import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { registerPlansHandlers } from '../plans';

const instruction = jest.fn<Promise<{ plan: null }>, [string, ...unknown[]]>(
  () => Promise.resolve({ plan: null }),
);
registerPlansHandlers(
  () => null,
  { instruction, query: jest.fn() } as never,
  () => ({ kind: 'desktop-window', grants: [] }) as never,
);

const WRITES = [
  {
    name: 'update',
    channel: IPC_CHANNELS.trackedPlansUpdate,
    operation: 'core.plan.update',
    request: {
      projectId: 'project-1',
      worktreeId: 'worktree-1',
      planId: 'plan-1',
      reviewStatus: 'approved',
    },
  },
  {
    name: 'delete',
    channel: IPC_CHANNELS.trackedPlansDelete,
    operation: 'core.plan.delete',
    request: {
      projectId: 'project-1',
      worktreeId: 'worktree-1',
      planId: 'plan-1',
    },
  },
] as const;

function call(channel: string, request: unknown): Promise<unknown> {
  const handler = handlers.get(channel);
  if (!handler) throw new Error(`No handler for ${channel}`);
  return handler({ sender: { id: 7 } }, request);
}

async function refusal(promise: Promise<unknown>): Promise<string | undefined> {
  const error: unknown = await promise.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  return readErrorClassification(error)?.code ?? String(error);
}

describe.each(WRITES)(
  'a remote tracked plan $name (CAN-8632)',
  ({ channel, operation, request }) => {
    beforeEach(() => {
      instruction.mockClear();
      guard = undefined;
    });

    it('is refused, writing nothing, from a session already unpaired', async () => {
      guard = (): boolean => false;
      await expect(refusal(call(channel, request))).resolves.toBe(
        'input.remote_plan_change_refused',
      );
      expect(instruction).not.toHaveBeenCalled();
    });

    it('is refused, writing nothing, when the pairing ends before the write', async () => {
      const checks = [true, false];
      guard = (): boolean => checks.shift() ?? false;
      await expect(refusal(call(channel, request))).resolves.toBe(
        'input.remote_plan_change_refused',
      );
      expect(instruction).not.toHaveBeenCalled();
    });

    it('is written while paired, and this computer writes as before', async () => {
      guard = (): boolean => true;
      await call(channel, request);
      guard = undefined;
      await call(channel, request);
      expect(instruction.mock.calls.map(([name]) => name)).toEqual([
        operation,
        operation,
      ]);
    });
  },
);
