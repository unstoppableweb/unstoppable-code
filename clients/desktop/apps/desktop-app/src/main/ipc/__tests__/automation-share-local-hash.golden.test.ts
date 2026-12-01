/**
 * CAN-8242: when an automation share lands, main keeps a hash of what the
 * shared copy was built from with the share link (`remote.localContentHash`),
 * so the share panel can say "Changes not published" after a later edit.
 * The hash is of the automation as it was when the share started, so an edit
 * made during the round trip still reads as unpublished, and it is the hash
 * the window computes from the automation it lists, so an untouched
 * automation never reads as changed. Create and update
 * (automations:shared:create and automations:shared:update, which App
 * Advisor's sharing calls too) both keep it. The hash only feeds that label,
 * so a share still goes out when reading it fails, with no hash kept
 * (CAN-8252).
 */
import { createHash } from 'node:crypto';
import { automationShareContentKey } from '@canopy/desktop-shared/lib/automation-sharing';
import type {
  AutomationRemoteMetadata,
  ScheduledActivity,
} from '@canopy/desktop-shared/types';
import type { SharedAutomationDetail } from '@canopy/protocol/automations';
import type * as OwnedChatProjection from '../../automations/owned-chat-projection';

let mockStored: ScheduledActivity[] = [];
const mockSetRemote = jest
  .fn<Promise<boolean>, [string, AutomationRemoteMetadata]>()
  .mockResolvedValue(true);
const mockCreateShared = jest.fn<Promise<SharedAutomationDetail>, [unknown]>();
const mockUpdateShared = jest.fn<Promise<SharedAutomationDetail>, [unknown]>();
let mockProjectionFails = false;

jest.mock('../../automations/service', () => ({
  getAutomationsService: (): object => ({
    allActivities: (): Promise<ScheduledActivity[]> =>
      Promise.resolve(mockStored.map((entry) => structuredClone(entry))),
    list: (): Promise<object> =>
      Promise.resolve({
        activities: mockStored.map((entry) => structuredClone(entry)),
        recentRuns: [],
      }),
    setActivityRemoteMetadata: mockSetRemote,
  }),
}));
jest.mock('../../automations/owned-chat-projection', () => {
  const actual = jest.requireActual<typeof OwnedChatProjection>(
    '../../automations/owned-chat-projection',
  );
  return {
    ...actual,
    projectOwnedChatAutomation: (
      ...args: Parameters<typeof actual.projectOwnedChatAutomation>
    ): ReturnType<typeof actual.projectOwnedChatAutomation> => {
      if (mockProjectionFails) throw new Error('The projection failed.');
      return actual.projectOwnedChatAutomation(...args);
    },
  };
});
jest.mock('../../automations/canopy-server-client', () => ({
  createSharedAutomation: (request: unknown): Promise<SharedAutomationDetail> =>
    mockCreateShared(request),
  updateSharedAutomation: (request: unknown): Promise<SharedAutomationDetail> =>
    mockUpdateShared(request),
  deleteSharedAutomation: jest.fn(),
  getSharedAutomation: jest.fn(),
  listSharedAutomations: jest.fn(),
  publishAutomationPublicShare: jest.fn(),
  revokeAutomationPublicShare: jest.fn(),
}));
jest.mock('../../canopy-cloud/client', () => ({
  ...jest.requireActual<Record<string, unknown>>('../../canopy-cloud/client'),
  assertCanopyCloudCapability: (): Promise<void> => Promise.resolve(),
}));
jest.mock('../../lib/resource-context', () => ({
  ...jest.requireActual<Record<string, unknown>>('../../lib/resource-context'),
  resourceContextEnabled: (): boolean => false,
}));

import {
  createSharedAutomationForCaller,
  listAutomationsForCaller,
  updateSharedAutomationForCaller,
} from '../automations';

const NOW = '2026-11-29T00:00:00.000Z';
const automation: ScheduledActivity = {
  version: 1,
  id: 'automation-1',
  name: 'Morning review',
  enabled: true,
  schedule: { kind: 'cron', expression: '0 9 * * *', timezone: 'local' },
  action: { type: 'app_advisor_prompt', prompt: 'Review the changes' },
  createdAt: NOW,
  updatedAt: NOW,
  failureCount: 0,
  // Run state the share never carries.
  lastRunAt: NOW,
};

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function detail(contentHash: string): SharedAutomationDetail {
  return {
    id: 'remote-automation',
    name: 'Morning review',
    description: '',
    contentHash,
    triggerKind: 'cron',
    actionType: 'app_advisor_prompt',
    shareScope: 'team',
    createdAt: NOW,
    updatedAt: NOW,
    createdBy: { id: 'acct-1', name: 'Ada' },
    canUpdate: true,
    canDelete: true,
    // The document itself never decides the local hash.
    automation: {},
  } as unknown as SharedAutomationDetail;
}

/** An edit the author saves while the share is in flight. */
function editDuringShare(): void {
  mockStored = [{ ...automation, name: 'Evening review' }];
}

function recordedHash(): string | undefined {
  const [, remote] = mockSetRemote.mock.calls.at(-1) ?? [];
  return remote?.localContentHash;
}

beforeEach(() => {
  mockProjectionFails = false;
  mockStored = [structuredClone(automation)];
  mockSetRemote.mockClear();
  mockCreateShared.mockReset().mockImplementation(() => {
    editDuringShare();
    return Promise.resolve(detail('cloud-1'));
  });
  mockUpdateShared.mockReset().mockImplementation(() => {
    editDuringShare();
    return Promise.resolve(detail('cloud-2'));
  });
});

const sharedDocument = {} as never;

it('keeps the hash of the automation as the window lists it when a share is created', async () => {
  const listed = (await listAutomationsForCaller()).activities.find(
    (entry) => entry.id === automation.id,
  );
  if (listed === undefined) throw new Error('The automation was not listed.');

  const result = await createSharedAutomationForCaller({
    activityId: automation.id,
    automation: sharedDocument,
    shareScope: 'team',
    teamId: 'team-1',
  });

  expect(result.ok).toBe(true);
  const [activityId, remote] = mockSetRemote.mock.calls.at(-1) ?? [];
  expect(activityId).toBe(automation.id);
  expect(remote).toMatchObject({
    remoteId: 'remote-automation',
    contentHash: 'cloud-1',
  });
  // The window hashes the automation it lists the same way.
  expect(recordedHash()).toBe(sha256(automationShareContentKey(listed)));
  // The edit saved during the round trip stays unpublished.
  expect(recordedHash()).not.toBe(
    sha256(automationShareContentKey(mockStored[0] ?? automation)),
  );
});

it('keeps the hash from before the request when a share is updated', async () => {
  const result = await updateSharedAutomationForCaller({
    activityId: automation.id,
    automationId: 'remote-automation',
    automation: sharedDocument,
    expectedContentHash: 'cloud-1',
    shareScope: 'team',
    teamId: 'team-1',
  });

  expect(result.ok).toBe(true);
  expect(mockSetRemote.mock.calls.at(-1)?.[1]).toMatchObject({
    contentHash: 'cloud-2',
  });
  expect(recordedHash()).toBe(sha256(automationShareContentKey(automation)));
});

it('still shares, keeping no hash, when reading the hash fails', async () => {
  mockProjectionFails = true;

  const created = await createSharedAutomationForCaller({
    activityId: automation.id,
    automation: sharedDocument,
    shareScope: 'team',
    teamId: 'team-1',
  });
  expect(created.ok).toBe(true);
  expect(mockCreateShared).toHaveBeenCalledTimes(1);
  const [, createdRemote] = mockSetRemote.mock.calls.at(-1) ?? [];
  expect(createdRemote).toMatchObject({ contentHash: 'cloud-1' });
  // No hash, so the panel says nothing rather than guessing.
  expect(createdRemote).not.toHaveProperty('localContentHash');

  const updated = await updateSharedAutomationForCaller({
    activityId: automation.id,
    automationId: 'remote-automation',
    automation: sharedDocument,
    expectedContentHash: 'cloud-1',
    shareScope: 'team',
    teamId: 'team-1',
  });
  expect(updated.ok).toBe(true);
  expect(mockUpdateShared).toHaveBeenCalledTimes(1);
  const [, updatedRemote] = mockSetRemote.mock.calls.at(-1) ?? [];
  expect(updatedRemote).toMatchObject({ contentHash: 'cloud-2' });
  expect(updatedRemote).not.toHaveProperty('localContentHash');
});

it('ignores run state and local-only fields, so only an edit to what travels reads as one', () => {
  const ran: ScheduledActivity = {
    ...automation,
    lastRunAt: '2026-11-30T09:00:00.000Z',
    failureCount: 3,
    enabled: false,
  };
  expect(automationShareContentKey(automation)).toBe(
    automationShareContentKey(ran),
  );
  // Nor does a field the share never carries, such as the approval mode.
  const localOnly: ScheduledActivity = {
    ...automation,
    action: {
      type: 'app_advisor_prompt',
      prompt: 'Review the changes',
      approvalMode: 'full-access',
    },
  };
  expect(automationShareContentKey(automation)).toBe(
    automationShareContentKey(localOnly),
  );
  expect(automationShareContentKey(automation)).not.toBe(
    automationShareContentKey({
      ...automation,
      action: { type: 'app_advisor_prompt', prompt: 'Review and test' },
    }),
  );
});
