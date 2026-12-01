// CAN-7396 golden: the project-agent access setting decides whether a
// project's code and cowork agents may use the Orchestrator. It never gates
// the Orchestrator itself. So a legacy watcher whose destination is the
// default Bot (the Orchestrator chat) still matches and delivers while the
// setting is off for every owner. The watcher service, the access decision
// and the Bot admission that delivery runs for a Bot destination are real; the
// other host mocks come from the watcher store fixture, and every real project
// here is Personal.
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { APP_ADVISOR_PROJECT_ID } from '@canopy/protocol/chat-targets';
import type * as AccessModule from '../../lib/app-advisor-project-agent-access';
import type * as ChatWatcherAccessModule from '../chat-watcher-access';
import {
  configure,
  deliver,
  fire,
  mockDirectory,
  service,
  setDirectory,
} from '../../__tests__/watcher-store.fixture';

const access = jest.requireActual<typeof AccessModule>(
  '../../lib/app-advisor-project-agent-access',
);
const workspaceContext = {
  subscribe: (): (() => void) => (): void => undefined,
  initialize: (): Promise<void> => Promise.resolve(),
  whenIdle: (): Promise<void> => Promise.resolve(),
  accountEpoch: (): number => 1,
};

const orchestratorChat = {
  projectId: APP_ADVISOR_PROJECT_ID,
  worktreeId: 'entry-1',
  chatId: 'orchestrator-chat',
};

async function storedRows(): Promise<
  Array<{ status: unknown; pendingLocalDelivery: unknown }>
> {
  const raw: unknown = JSON.parse(
    await readFile(join(mockDirectory, 'app-advisor-watchers.json'), 'utf8'),
  );
  if (
    typeof raw !== 'object' ||
    raw === null ||
    !('watchers' in raw) ||
    !Array.isArray(raw.watchers)
  )
    throw new Error('The watcher store has no rows.');
  const rows: unknown[] = raw.watchers;
  return rows.map((row) => {
    if (typeof row !== 'object' || row === null)
      throw new Error('A watcher row is not an object.');
    return {
      status: 'status' in row ? row.status : undefined,
      pendingLocalDelivery:
        'pendingLocalDelivery' in row ? row.pendingLocalDelivery : undefined,
    };
  });
}

describe('a legacy watcher to the Orchestrator with project-agent access off (CAN-7396)', () => {
  beforeAll(() => {
    // The fixture replaces the access module and the Bot admission; this
    // golden judges the real ones.
    Object.assign(
      jest.requireMock<Record<string, unknown>>(
        '../../lib/app-advisor-project-agent-access',
      ),
      access,
    );
    Object.assign(
      jest.requireMock<Record<string, unknown>>('../chat-watcher-access'),
      {
        captureChatWatcherBotAdmission: jest.requireActual<
          typeof ChatWatcherAccessModule
        >('../chat-watcher-access').captureChatWatcherBotAdmission,
      },
    );
    Object.assign(
      jest.requireMock<Record<string, unknown>>(
        '../../lib/workspace-context-service',
      ),
      { getWorkspaceContextService: (): unknown => workspaceContext },
    );
    // The Orchestrator chat lives in its Work Entry.
    Object.assign(
      jest.requireMock<Record<string, unknown>>(
        '../../lib/cowork-work-entries',
      ),
      {
        resolveWorkEntryForChat: (): Promise<unknown> =>
          Promise.resolve({
            entryId: orchestratorChat.worktreeId,
            archivedInEntryId: null,
          }),
      },
    );
    Object.assign(
      jest.requireMock<Record<string, unknown>>(
        '../../services/background-execution-context',
      ),
      {
        resolveBackgroundWorkspaceTarget: (): Promise<unknown> =>
          Promise.resolve({ workspaceOwner: { kind: 'personal' } }),
      },
    );
  });

  beforeEach(async () => {
    setDirectory(await mkdtemp(join(tmpdir(), 'default-bot-watcher-')));
    configure();
    access.resetAppAdvisorProjectAgentAccessForTests();
    access.setAppAdvisorProjectAgentAccess({
      mode: 'disabled',
      selectedOwners: [],
    });
  });

  afterEach(async () => {
    access.resetAppAdvisorProjectAgentAccessForTests();
    await rm(mockDirectory, { recursive: true, force: true });
  });

  it('denies a project agent but never the Orchestrator', async () => {
    await expect(
      access.decideAppAdvisorAccessForCaller({
        projectId: 'project-1',
        worktreeId: 'worktree-1',
      }),
    ).resolves.toEqual({ allowed: false, reason: 'advisor_access_disabled' });
    await expect(
      access.decideAppAdvisorAccessForCaller(orchestratorChat),
    ).resolves.toEqual({ allowed: true });
  });

  it('matches a pipeline completion and delivers it to the Orchestrator chat', async () => {
    await expect(
      service.setup(
        {
          watchers: [
            {
              trigger: 'worktree_pipeline_completion',
              target: {
                kind: 'worktree_pipeline',
                projectId: 'project-1',
                worktreeId: 'worktree-1',
              },
            },
          ],
        },
        orchestratorChat,
        { toolUseId: 'orchestrator-watch' },
      ),
    ).resolves.toMatchObject({ ok: true });

    await fire();

    expect(deliver).toHaveBeenCalledTimes(1);
    expect(deliver.mock.calls[0]?.[0]).toMatchObject(orchestratorChat);
    const rows = await storedRows();
    expect(rows.map((row) => row.status)).toEqual(['fired']);
    expect(rows[0]?.pendingLocalDelivery).toBeUndefined();
  });
});
