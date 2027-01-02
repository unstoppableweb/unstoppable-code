/** @jest-environment jsdom */
import {
  act,
  isValidElement,
  type ComponentProps,
  type JSX,
  type ReactElement,
  useState,
} from 'react';
import {
  useCapabilityPackageShare,
  type CapabilityPackageShareState,
} from '@canopy/ui-app/sharing';
import {
  screenSharedBotContent,
  type BotShareFixRequest,
  type BotShareFixResponse,
} from '@canopy/protocol/bots';
import {
  BOT_SHARE_COPY,
  BotSharePreviewBody,
  type BotShareContentsProps,
} from '@canopy/ui-app/bots';
import { createRoot, type Root } from 'react-dom/client';
import type { SharedSkillDetail } from '@canopy/desktop-shared/types/skills';
import type { DesktopShareResourceDialog } from '@/components/shared/share/DesktopShareResourceDialog';
import type {
  BotSharePublishResponse,
  BotShareState,
} from '@canopy/desktop-shared/lib/bot-share';
import {
  SharePanel,
  type ShareAccess,
  type ShareAccessChoice,
} from '@canopy/ui-app/sharing';
import { createHash, webcrypto } from 'crypto';
import { serializeSharedAgentForHash } from '@canopy/protocol/agents';
import type {
  AgentModelDefinition,
  SharedAgentDetail,
  SharedAgentDocument,
} from '@canopy/execution-engine/types/agent-models';
import { emptyPluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import { ShareAgentModal } from '../../agents/ShareAgentModal';
import { ShareBotDialog } from '../../bots/share/ShareBotDialog';
import type {
  CollectionConfig,
  SharedCollectionDetail,
} from '@canopy/desktop-shared/types/collections';
import type {
  PipelineInfo,
  SharedPipelineDetail,
} from '@canopy/execution-engine/types/pipeline';
import { ShareCollectionModal } from '../../collections/ShareCollectionModal';
import { SharePipelineModal } from '../../pipeline/SharePipelineModal';
import { ShareSkillModal } from '../ShareSkillModal';
import {
  useOpenSkillSuggestions,
  useSkillSuggestionStore,
} from '@/stores/skillSuggestionStore';
import { useSkillList } from '@/hooks/useSkillList';
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

type DialogProps = ComponentProps<typeof DesktopShareResourceDialog>;
type PackageSelection = NonNullable<
  Parameters<DialogProps['share']>[0]['packageSelection']
>;
let mockDialogProps: DialogProps | null = null;

jest.mock('@/components/shared/share/DesktopShareResourceDialog', () => ({
  DesktopShareResourceDialog: (props: DialogProps): null => {
    mockDialogProps = props;
    return null;
  },
  loadDesktopShareAccount: (): Promise<{ id: string }> =>
    Promise.resolve({ id: 'acct-1' }),
  subscribeDesktopAccountChanged: (): (() => void) => () => undefined,
}));
jest.mock('@canopy/desktop-instrumentation/client', () => ({
  reportClientAppError: (): void => undefined,
}));
jest.mock('@/hooks/useCurrentUiStateReporter', () => ({
  useCurrentUiStateReporter: (): void => undefined,
}));
jest.mock('@/lib/share-links', () => ({
  createShareLinkResolver: (): unknown => ({
    linkFromDetail: (): Promise<null> => Promise.resolve(null),
    resolveLink: (): Promise<{ url: string }> =>
      Promise.resolve({ url: 'https://cloud.example/s/skill' }),
  }),
  resolveSharedSkillUrl: (): string => 'https://cloud.example/s/skill',
  resolveSharedAgentUrl: (): string => 'https://cloud.example/s/agent',
  AGENT_PUBLIC_SHARE_CHANGED_EVENT: 'test:agent-public-share-changed',
}));
jest.mock('@/hooks/useUnifiedTableData', () => ({
  useUnifiedTableData: (): { rows: never[]; loading: boolean } => ({
    rows: [],
    loading: false,
  }),
}));
jest.mock('@/lib/fixShareDependenciesWithAI', () => ({
  shareRepairBinding: (): undefined => undefined,
  skillShareRepairEligibility: (): Record<string, never> => ({}),
  pipelineShareRepairEligibility: (): Record<string, never> => ({}),
}));
jest.mock('@/lib/sharedCollections', () => ({
  convertLocalCollectionToEditable: (): unknown => ({
    editable: { name: 'Ops kit', description: 'Ops.', items: [] },
  }),
  buildSharedCollectionPayload: (): Promise<unknown> =>
    Promise.resolve({ rawCollection: 'name: Ops kit\n', customSkills: [] }),
}));
let mockOrgProjectsEnabled = false;
jest.mock('@/hooks/useCanopyOrgProjectsEnabled', () => ({
  useCanopyOrgProjectsEnabled: (): boolean => mockOrgProjectsEnabled,
  organizationProjectsAvailable: (): boolean => mockOrgProjectsEnabled,
}));
jest.mock('@/lib/pipelineDocument', () => ({
  serializePipelineDocument: (): string => 'name: Deploy\n',
  projectPipelineRelativePath: (): null => null,
}));

const AT = '2026-11-19T00:00:00.000Z';
const CREATED_HASH = 'd'.repeat(64);
const STORED_SKILL = `---\nname: deploy-env\ndescription: Deploys.\n---\nRun with NPM_TOKEN=npm_${'x'.repeat(8)} set.\n`;
const SHARED = {
  createdAt: AT,
  updatedAt: AT,
  canUpdate: true,
  canDelete: true,
  publicShare: null,
};
const ACCOUNT = { id: 'acct-1', name: null, email: null };
const ORG_OWNER = { type: 'organization' as const, id: 'org-1', name: 'Org' };
const ORG_SHARE = { scope: 'organization' as const, organizationId: 'org-1' };
const TEAM_SHARE = { scope: 'team' as const, teamId: 'team-1' };

const skillDetail = (
  overrides: Partial<SharedSkillDetail> = {},
): SharedSkillDetail => ({
  ...SHARED,
  id: 'remote-1',
  name: 'deploy-env',
  description: 'Deploys.',
  contentHash: 'c'.repeat(64),
  shareScope: 'team',
  owner: {
    type: 'team',
    id: 'team-1',
    name: 'Ops',
    organization: { id: 'org-1', name: 'Org' },
  },
  createdBy: ACCOUNT,
  rawSkill: STORED_SKILL,
  ...overrides,
});
const collectionDetail: SharedCollectionDetail = {
  ...SHARED,
  id: 'remote-new',
  name: 'Ops kit',
  description: 'Ops.',
  contentHash: CREATED_HASH,
  itemCounts: { skills: 0, plugins: 0, customSkills: 0 },
  shareScope: 'organization',
  owner: ORG_OWNER,
  createdBy: ACCOUNT,
  rawCollection: 'name: Ops kit\n',
  collection: { version: 1, name: 'Ops kit', description: 'Ops.', items: [] },
  customSkills: [],
};
const pipelineDetail: SharedPipelineDetail = {
  ...SHARED,
  id: 'remote-new',
  name: 'Deploy',
  description: 'Deploys.',
  icon: 'rocket',
  version: '1',
  triggerTypes: ['dispatch'],
  createdBy: { id: 'acct-1', name: 'Me' },
  shareScope: 'organization',
  rawPipeline: 'name: Deploy\n',
  contentHash: CREATED_HASH,
};
const COLLECTION: CollectionConfig = {
  id: 'collection-local',
  name: 'Ops kit',
  description: 'Ops.',
  skills: [],
  plugins: [],
  mcpServers: [],
  updatedAt: AT,
};
const PIPELINE: PipelineInfo = {
  id: 'pipeline-local',
  name: 'Deploy',
  filename: 'deploy.yaml',
  description: 'Deploys.',
  icon: 'rocket',
  createdAt: AT,
  updatedAt: AT,
  source: 'user',
  readonly: false,
};
const DIALOG = {
  onClose: (): void => undefined,
  onOpenAccountSettings: (): void => undefined,
  onShared: (): void => undefined,
};

type Request = Record<string, unknown>;
const mounted: { root: Root; host: HTMLElement }[] = [];
const restore: (() => void)[] = [];

function mount(element: ReactElement): {
  host: HTMLElement;
  render: (next: ReactElement) => void;
} {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  mounted.push({ root, host });
  const render = (next: ReactElement): void => {
    act(() => root.render(next));
  };
  render(element);
  return { host, render };
}
function setWindow(values: object): void {
  const previous = Object.fromEntries(
    Object.keys(values).map((key): [string, unknown] => [
      key,
      Reflect.get(window, key),
    ]),
  );
  restore.push(() => void Object.assign(window, previous));
  Object.assign(window, values);
}
const signedIn = (): void =>
  setWindow({
    api: {
      loadCanopyCloudAccount: () =>
        Promise.resolve({ account: { id: 'acct-1' } }),
    },
  });
afterEach(() => {
  for (const { root, host } of mounted.splice(0)) {
    act(() => root.unmount());
    host.remove();
  }
  for (const undo of restore.splice(0)) undo();
  mockDialogProps = null;
  mockOrgProjectsEnabled = false;
});

function dialog(): DialogProps {
  if (mockDialogProps === null) throw new Error('dialog not rendered');
  return mockDialogProps;
}
const nextTurn = (): Promise<void> =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
async function until(check: () => boolean, between = nextTurn): Promise<void> {
  for (let turn = 0; turn < 50 && !check(); turn += 1) await between();
  expect(check()).toBe(true);
}
const preflight = (): Promise<void> =>
  act(async () => {
    await dialog().preflight?.();
  });
async function share(
  request: Parameters<DialogProps['share']>[0],
): Promise<unknown> {
  let outcome: unknown;
  await act(async () => {
    outcome = await dialog().share(request);
  });
  return outcome;
}
const all = (id: string): HTMLElement[] => [
  ...document.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`),
];
const one = (id: string): HTMLElement | undefined => all(id)[0];
async function press(element: HTMLElement | undefined): Promise<void> {
  await act(async () => {
    element?.click();
    await Promise.resolve();
  });
}
async function click(id: string): Promise<void> {
  await until(() => one(id) !== undefined);
  await press(one(id));
}

async function reviewPackage(): Promise<PackageSelection> {
  await preflight();
  const port = dialog().capabilityPackage?.port;
  if (!port) throw new Error('package port missing');
  const analysis = await port.analyze({});
  return {
    analysisId: analysis.analysisId,
    selectedOptionalResourceIds: [],
    analysis,
  };
}
const packageBridge = (): {
  analyzeCapabilityPackage: jest.Mock;
  cancelCapabilityPackageAnalysis: jest.Mock;
  commitCapabilityPackage: jest.Mock;
} => ({
  analyzeCapabilityPackage: jest.fn(() =>
    Promise.resolve({
      analysisId: 'analysis-1',
      state: 'ready',
      manifest: null,
    }),
  ),
  cancelCapabilityPackageAnalysis: jest.fn(),
  commitCapabilityPackage: jest.fn(() =>
    Promise.resolve({
      ok: true,
      value: {
        capabilityPackage: { version: 1, digest: 'pp:v1:abc' },
        committedPackageUploadId: 'upload-1',
      },
    }),
  ),
});
const saving = (value: object): jest.Mock<Promise<unknown>, [Request]> =>
  jest.fn<Promise<unknown>, [Request]>(() =>
    Promise.resolve({ ok: true, value }),
  );

function openSkill(
  localText: string,
  stored: Partial<SharedSkillDetail> = {},
  linked = true,
): ReturnType<typeof packageBridge> &
  Record<'createShared' | 'updateShared', ReturnType<typeof saving>> {
  let shared = skillDetail(stored);
  const created = skillDetail({
    id: 'remote-new',
    contentHash: CREATED_HASH,
    shareScope: 'organization',
  });
  const skills = {
    ...packageBridge(),
    readRawSkill: (): Promise<string> => Promise.resolve(localText),
    getShared: (): Promise<SharedSkillDetail> => Promise.resolve(shared),
    updateShared: saving(skillDetail({ shareScope: 'private' })),
    createShared: jest.fn<Promise<unknown>, [Request]>(() => {
      shared = created;
      return Promise.resolve({ ok: true, value: created });
    }),
  };
  setWindow({ skills });
  const remote = {
    accountId: 'acct-1',
    remoteId: 'remote-1',
    contentHash: 'c'.repeat(64),
    shareScope: stored.shareScope ?? 'team',
    sharedAt: AT,
  };
  mount(
    <ShareSkillModal
      skill={{
        sourceId: 'custom:app',
        name: 'deploy-env',
        ...(linked && { remote }),
      }}
      {...DIALOG}
    />,
  );
  return skills;
}

it.each([
  ['keeps', 'an unchanged team skill goes', STORED_SKILL, {}, 'private'],
  ['replaces', 'an edited skill goes', `${STORED_SKILL}More.\n`, {}, 'private'],
  [
    'replaces',
    'a skill that is already private is saved',
    STORED_SKILL,
    { shareScope: 'private', owner: { type: 'user', id: 'u1', name: null } },
    'private',
  ],
  [
    'replaces',
    'an unchanged skill is opened up',
    STORED_SKILL,
    {},
    'organization',
  ],
] as const)(
  '%s the stored files when %s to its new audience',
  async (effect, _what, text, stored, scope) => {
    const skills = openSkill(text, stored);
    const packageSelection = await reviewPackage();
    await share({
      ...(scope === 'organization' ? ORG_SHARE : { scope }),
      packageSelection,
    });
    const [[sent]] = skills.updateShared.mock.calls;
    expect(sent).toMatchObject({
      skillId: 'remote-1',
      rawSkill: text,
      shareScope: scope,
    });
    if (effect === 'keeps') {
      expect(sent).toHaveProperty('preservePackage', true);
      expect(sent).not.toHaveProperty('capabilityPackage');
      expect(sent).not.toHaveProperty('committedPackageUploadId');
      expect(skills.commitCapabilityPackage).not.toHaveBeenCalled();
    } else {
      expect(sent).not.toHaveProperty('preservePackage');
      expect(skills.commitCapabilityPackage).toHaveBeenCalledTimes(1);
    }
  },
);

describe('a second change in one open Share dialog updates the first share', () => {
  const changeTwice = async (): Promise<void> => {
    await share({ ...ORG_SHARE, packageSelection: await reviewPackage() });
    await share({ ...TEAM_SHARE, packageSelection: await reviewPackage() });
  };
  const FIRST_SHARE = { expectedContentHash: CREATED_HASH, shareScope: 'team' };

  it.each([false, true])(
    'for a skill (whose earlier share was deleted: %s)',
    async (deleted) => {
      signedIn();
      const skills = openSkill(STORED_SKILL, {}, deleted);
      if (deleted)
        skills.updateShared.mockRejectedValueOnce(
          Object.assign(new Error('Not found'), { status: 404 }),
        );
      await changeTwice();
      expect(skills.createShared).toHaveBeenCalledTimes(1);
      expect(skills.updateShared).toHaveBeenCalledTimes(deleted ? 2 : 1);
      expect(skills.updateShared).toHaveBeenLastCalledWith(
        expect.objectContaining({ ...FIRST_SHARE, skillId: 'remote-new' }),
      );
    },
  );

  it('for a collection', async () => {
    const collections = {
      ...packageBridge(),
      getShared: jest.fn(),
      createShared: saving(collectionDetail),
      updateShared: saving({ ...collectionDetail, shareScope: 'team' }),
    };
    setWindow({
      collections,
      skills: {
        loadSkills: () => Promise.resolve({ success: true, data: [] }),
      },
      plugins: {
        loadMarketplaces: () =>
          Promise.resolve({ success: true, data: { marketplaces: [] } }),
      },
    });
    mount(<ShareCollectionModal collection={COLLECTION} {...DIALOG} />);
    await changeTwice();
    expect(collections.createShared).toHaveBeenCalledTimes(1);
    expect(collections.updateShared.mock.calls).toMatchObject([
      [{ ...FIRST_SHARE, collectionId: 'remote-new' }],
    ]);
  });

  it('for a pipeline, with a fresh analysis because the service accepts each one once', async () => {
    let analyses = 0;
    const createSharedPackaged = jest.fn<Promise<unknown>, [Request]>(() =>
      Promise.resolve({ success: true, data: pipelineDetail }),
    );
    setWindow({
      pipelines: {
        getShared: jest.fn(),
        analyzePackage: () =>
          Promise.resolve({
            success: true,
            data: {
              analysisId: `analysis-${String(++analyses)}`,
              state: 'ready',
              manifest: null,
              pipelineContentHash: CREATED_HASH,
              blockers: [],
              expiresAt: '2999-01-01T00:00:00.000Z',
            },
          }),
        cancelPackageAnalysis: () => Promise.resolve(),
        createSharedPackaged,
      },
    });
    const review: { current: CapabilityPackageShareState | null } = {
      current: null,
    };
    function Review(): null {
      const port = mockDialogProps?.capabilityPackage?.port ?? null;
      review.current = useCapabilityPackageShare({
        port,
        enabled: port !== null,
      });
      return null;
    }
    mount(
      <>
        <SharePipelineModal
          pipeline={{ name: 'Deploy', on: 'dispatch', jobs: {} }}
          localPipelineInfo={PIPELINE}
          {...DIALOG}
        />
        <Review />
      </>,
    );
    for (const audience of [ORG_SHARE, TEAM_SHARE]) {
      await until(() => Boolean(review.current?.selection()));
      const packageSelection = review.current?.selection();
      if (!packageSelection) throw new Error('no analysis selected');
      await share({ ...audience, packageSelection });
      act(() => review.current?.consume(packageSelection.analysisId));
      expect(review.current?.blocked).toBe(true);
      expect(review.current?.selection()?.analysisId).not.toBe(
        packageSelection.analysisId,
      );
    }
    const [[first], [second]] = createSharedPackaged.mock.calls;
    expect(first).not.toHaveProperty('remoteId');
    expect(second).toMatchObject({
      remoteId: 'remote-new',
      expectedContentHash: CREATED_HASH,
    });
    expect(second?.analysisId).not.toBe(first?.analysisId);
  });
});

describe('the Bot share dialog', () => {
  const botState = (instructions: string): BotShareState => {
    const document: BotShareState['document'] = {
      version: 1,
      id: 'bot-1',
      name: 'Helper',
      description: null,
      glyph: { kind: 'default' },
      instructions,
      plugins: [],
      routines: [],
    };
    return {
      share: null,
      remote: { status: 'none' },
      include: { plugins: false, routines: false },
      currentContentHash: 'b'.repeat(64),
      changedSinceShared: false,
      document,
      excluded: [],
      screening: screenSharedBotContent(document),
    };
  };
  function openBot(bots: object): void {
    setWindow({ api: { bots } });
    mount(
      <ShareBotDialog
        botId="bot-1"
        botName="Helper"
        onClose={DIALOG.onClose}
        onOpenAccountSettings={DIALOG.onOpenAccountSettings}
      />,
    );
  }

  it('keeps Stop sharing while a refresh fails, and drops it once a read shows no share', async () => {
    const shareGetState = jest.fn(() => Promise.resolve(botState('Help.')));
    const published: BotSharePublishResponse = {
      ok: true,
      share: {
        sharedBotId: 'shared-bot-1',
        audience: 'public',
        publishedAt: AT,
        includePlugins: false,
        includeRoutines: false,
        link: null,
      },
      publicLinkFailed: true,
    };
    openBot({
      shareGetState,
      sharePublish: () => Promise.resolve(published),
      shareStop: jest.fn(),
    });
    await preflight();
    await until(() => dialog().accountId === 'acct-1');
    expect(dialog().stopSharing).toBeUndefined();
    shareGetState.mockRejectedValueOnce(new Error('offline'));
    await expect(share({ scope: 'public' })).resolves.toEqual({
      publicLinkFailed: true,
    });
    expect(shareGetState).toHaveBeenCalledTimes(2);
    expect(dialog().stopSharing).toBeDefined();
    expect(dialog().existingShare).toMatchObject({ audience: 'public' });
    await preflight();
    await until(() => dialog().stopSharing === undefined);
    expect(dialog().existingShare).toBeUndefined();
  });

  describe('Fix and Fix all', () => {
    const LINES = [
      '# Helper',
      'Read /Users/ana/a.md first.',
      'Logs live in /Users/ana/logs.',
      'Notes live in /Users/ana/notes.',
    ];
    const FIXED: Readonly<Record<number, string>> = {
      2: 'Read the plan in <your project folder> first.',
      3: 'Logs live in <your logs folder>.',
    };
    interface FlaggedBot {
      file: { content: string; revision: string };
      saves: string[];
      asked: (readonly number[])[];
    }
    async function openFlagged(
      probe: BotShareFixResponse = { ok: true, revision: '', proposals: [] },
    ): Promise<{
      bot: FlaggedBot;
      shows: (id: string, count: number) => Promise<void>;
    }> {
      const bot: FlaggedBot = {
        file: { content: LINES.join('\n'), revision: 'rev-1' },
        saves: [],
        asked: [],
      };
      openBot({
        shareGetState: () => Promise.resolve(botState(bot.file.content)),
        sharePublish: jest.fn(),
        shareStop: jest.fn(),
        shareFixLines: ({
          lines,
        }: BotShareFixRequest): Promise<BotShareFixResponse> => {
          bot.asked.push(lines);
          const current = bot.file.content.split('\n');
          return Promise.resolve(
            lines.length === 0
              ? probe
              : {
                  ok: true,
                  revision: bot.file.revision,
                  proposals: lines.map((line) => ({
                    line,
                    before: current[line - 1] ?? '',
                    after: FIXED[line] ?? null,
                  })),
                },
          );
        },
        loadSettings: () => Promise.resolve({ instructions: { ...bot.file } }),
        saveSettings: ({
          content,
          revision,
        }: {
          content: string;
          revision: string;
        }) => {
          if (revision !== bot.file.revision)
            return Promise.reject(new Error('conflict'));
          bot.saves.push(content);
          bot.file = { content, revision: `${revision}+` };
          return Promise.resolve({
            kind: 'instructions',
            revision: bot.file.revision,
          });
        },
      });
      await preflight();
      const preview = mount(<></>);
      const shows = (id: string, count: number): Promise<void> =>
        until(
          () => all(id).length === count,
          async () => {
            await nextTurn();
            const options = dialog().extraOptions;
            if (isValidElement<BotShareContentsProps>(options))
              preview.render(<BotSharePreviewBody {...options.props} />);
          },
        );
      await shows('bot-share-fix', 3);
      expect(bot.asked).toEqual([[]]);
      return { bot, shows };
    }
    const fixLine = (line: number): Promise<void> =>
      press(
        all('bot-share-fix').find((b) => b.dataset['line'] === String(line)),
      );

    it('previews one line, saves only it on Apply, and saves nothing over an edit made meanwhile', async () => {
      const { bot, shows } = await openFlagged();
      await fixLine(2);
      await shows('bot-share-fix-proposal', 1);
      expect(bot.asked.at(-1)).toEqual([2]);
      expect(one('bot-share-fix-before')?.textContent).toBe(LINES[1]);
      expect(one('bot-share-fix-after')?.textContent).toBe(FIXED[2]);
      expect(bot.saves).toEqual([]);
      await click('bot-share-fix-apply');
      await shows('bot-share-fix', 2);
      const saved = [LINES[0], FIXED[2], LINES[2], LINES[3]].join('\n');
      expect(bot.saves).toEqual([saved]);
      await fixLine(3);
      await shows('bot-share-fix-proposal', 1);
      bot.file = { content: `${saved}\nMore.`, revision: 'rev-elsewhere' };
      await click('bot-share-fix-apply');
      await shows('bot-share-fix-error', 1);
      expect(one('bot-share-fix-error')?.textContent).toContain(
        BOT_SHARE_COPY.fixChanged,
      );
      expect(bot.saves).toEqual([saved]);
    });

    it('fixes every flagged line at once, and says which could not be fixed', async () => {
      const { bot, shows } = await openFlagged();
      await click('bot-share-fix-all');
      await shows('bot-share-fix-proposal', 3);
      expect(bot.asked.at(-1)).toEqual([2, 3, 4]);
      expect(
        all('bot-share-fix-proposal').map((row) => row.dataset['fixed']),
      ).toEqual(['true', 'true', 'false']);
      expect(document.body.textContent).toContain(BOT_SHARE_COPY.fixCouldNot);
      await click('bot-share-fix-apply');
      await shows('bot-share-fix', 1);
      expect(bot.saves).toEqual([
        [LINES[0], FIXED[2], FIXED[3], LINES[3]].join('\n'),
      ]);
    });

    it('is disabled, with the reason, when no model can be used', async () => {
      const { bot, shows } = await openFlagged({
        ok: false,
        reason: 'no_access',
      });
      await shows('bot-share-fix-unavailable', 1);
      expect(one('bot-share-fix-unavailable')?.textContent).toBe(
        BOT_SHARE_COPY.fixErrors.no_access,
      );
      for (const button of [
        ...all('bot-share-fix'),
        ...all('bot-share-fix-all'),
      ])
        expect(button).toHaveProperty('disabled', true);
      await click('bot-share-fix-all');
      expect(bot.asked).toEqual([[]]);
    });
  });
});

describe('the share panel', () => {
  const TEAM: ShareAccessChoice = {
    kind: 'team',
    target: { id: 'team-1', name: 'Design' },
  };
  const ORG: ShareAccessChoice = {
    kind: 'organization',
    target: { id: 'org-1', name: 'Acme' },
  };
  const PUBLIC: ShareAccessChoice = { kind: 'public' };
  const link = 'https://cloud.example/s/bot';

  function openPanel(
    initial: ShareAccess,
    staged: boolean,
    change?: () => Promise<never>,
  ): {
    sent: ShareAccess[];
    stops: number;
    review: (_revision: string) => void;
  } {
    const seen: ReturnType<typeof openPanel> = {
      sent: [],
      stops: 0,
      review: () => undefined,
    };
    function Host(): JSX.Element {
      const [access, setAccess] = useState(initial);
      const [revision, setRevision] = useState('review-1');
      seen.review = setRevision;
      const stopSharing = {
        body: 'The link stops working.',
        onStop: (): Promise<void> => {
          seen.stops += 1;
          setAccess({ kind: 'none' });
          return Promise.resolve();
        },
      };
      return (
        <SharePanel
          resourceNoun="Bot"
          testIdPrefix="share-bot"
          title="Helper"
          stagedAccess={staged}
          access={access}
          link={access.kind === 'none' ? null : link}
          options={{
            status: 'ready',
            account: null,
            options: [TEAM, ORG, PUBLIC].map((choice) => ({
              access: choice,
              label: choice.kind,
              description: choice.kind,
            })),
          }}
          onChangeAccess={(next) => {
            if (change) return change();
            seen.sent.push(next);
            setAccess(next);
            return Promise.resolve({ link });
          }}
          {...(access.kind !== 'none' && { stopSharing })}
          reviewRevision={revision}
          copyText={() => Promise.resolve(true)}
          onClose={DIALOG.onClose}
        />
      );
    }
    mount(<Host />);
    return seen;
  }
  const pick = async (key: string): Promise<void> => {
    await click('share-bot-general-access');
    await click(`share-bot-option-${key}`);
  };
  const primary = (): unknown[] => {
    const button = one('share-bot-primary');
    return [
      button?.textContent,
      button instanceof HTMLButtonElement && button.disabled,
    ];
  };

  it('publishes a picked audience only on Share, and asks before Stop sharing stops it', async () => {
    const seen = openPanel({ kind: 'none' }, true);
    expect(primary()).toEqual(['Share', true]);
    await pick('team:team-1');
    expect(primary()).toEqual(['Share', false]);
    expect(one('share-bot-general-access-description')?.textContent).toBe(
      'Press Share to apply.',
    );
    act(() => seen.review('review-2'));
    expect(primary()).toEqual(['Share', true]);
    await pick('team:team-1');
    expect(seen.sent).toEqual([]);
    await click('share-bot-primary');
    await until(() => primary()[0] === 'Stop sharing');
    expect(seen.sent).toEqual([TEAM]);
    expect(one('share-bot-copy-link')).toBeDefined();

    await pick('organization:org-1');
    expect(primary()).toEqual(['Share', false]);
    await pick('team:team-1');
    expect(primary()[0]).toBe('Stop sharing');
    await pick('organization:org-1');
    await click('share-bot-primary');
    await until(() => primary()[0] === 'Stop sharing');
    expect(seen.sent).toEqual([TEAM, ORG]);

    await click('share-bot-primary');
    await until(() => one('share-bot-stop-confirm') !== undefined);
    expect(seen.stops).toBe(0);
    await click('share-bot-stop-confirm-action');
    await until(() => seen.stops === 1);
    expect(seen.sent).toEqual([TEAM, ORG]);
  });

  it.each([
    ['while asking to confirm', null, 'share-bot-public-confirm'],
    [
      'after a newer review closed that question',
      'review-2',
      'share-bot-error',
    ],
  ])(
    'shows a refusal %s, until the next review',
    async (_when, review, shownIn) => {
      const refused = 'This Bot changed since you reviewed it.';
      const answer = Promise.withResolvers<never>();
      const seen = openPanel({ kind: 'none' }, false, () => answer.promise);
      await pick('public');
      await click('share-bot-public-confirm-action');
      await act(async () => {
        if (review !== null) seen.review(review);
        answer.reject(new Error(refused));
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(one(shownIn)?.textContent).toContain(refused);
      expect(one('share-bot-public-confirm') === undefined).toBe(
        review !== null,
      );
      act(() => seen.review('review-3'));
      expect(one('share-bot-public-confirm')).toBeUndefined();
      expect(one('share-bot-error')).toBeUndefined();
    },
  );
});

describe('sharing a model preset', () => {
  const jsdomCrypto = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  beforeAll(() => {
    Object.defineProperty(globalThis, 'crypto', {
      configurable: true,
      value: webcrypto,
    });
  });
  afterAll(() => {
    if (jsdomCrypto) Object.defineProperty(globalThis, 'crypto', jsdomCrypto);
    else Reflect.deleteProperty(globalThis, 'crypto');
  });

  interface PresetCloud {
    shares: Map<string, SharedAgentDetail>;
    stored: AgentModelDefinition;
    changed: () => void;
  }
  async function openPreset(link: Partial<AgentModelDefinition> = {}): Promise<{
    cloud: PresetCloud;
    agents: Record<'createShared' | 'updateShared', ReturnType<typeof saving>>;
    reload: () => Promise<void>;
  }> {
    const shares = new Map<string, SharedAgentDetail>();
    const cloud: PresetCloud = {
      shares,
      stored: {
        id: 'preset-1',
        name: 'Reviewer',
        baseModel: 'sonnet',
        instructions: 'Review the diff.',
        pluginSelections: emptyPluginSelections(),
        createdAt: AT,
        updatedAt: AT,
        ...link,
      },
      changed: (): void => undefined,
    };
    const save = (id: string, request: Request): Promise<unknown> => {
      const { stored } = cloud;
      const agent: SharedAgentDocument = {
        version: 1,
        id: stored.id,
        name: stored.name,
        baseModel: stored.baseModel,
        instructions: stored.instructions,
        plugins: [],
      };
      const team = request['shareScope'] === 'team';
      const value: SharedAgentDetail = {
        ...SHARED,
        id,
        name: 'Reviewer',
        modelId: `agent:${id}`,
        baseModel: 'sonnet',
        instructionsPreview: 'Review the diff.',
        contentHash: createHash('sha256')
          .update(serializeSharedAgentForHash(agent))
          .digest('hex'),
        shareScope: team ? 'team' : 'organization',
        owner: team
          ? {
              type: 'team',
              id: 'team-1',
              name: 'Design',
              organization: { id: 'org-1', name: 'Acme' },
            }
          : ORG_OWNER,
        createdBy: ACCOUNT,
        agent,
      };
      shares.set(id, value);
      cloud.stored = {
        ...stored,
        remoteId: id,
        remoteAccountId: 'acct-1',
        remoteContentHash: value.contentHash,
      };
      return Promise.resolve({ ok: true, value });
    };
    const gone = (): Promise<never> =>
      Promise.reject(Object.assign(new Error('gone'), { status: 404 }));
    const agents = {
      get: (): Promise<AgentModelDefinition> =>
        Promise.resolve({ ...cloud.stored }),
      getShared: (id: string): Promise<SharedAgentDetail | undefined> =>
        shares.has(id) ? Promise.resolve(shares.get(id)) : gone(),
      createShared: jest.fn((request: Request) => save('remote-1', request)),
      updateShared: jest.fn((request: Request) => {
        const id = String(request['agentId']);
        return shares.has(id) ? save(id, request) : gone();
      }),
      onChanged: (callback: () => void) => {
        cloud.changed = callback;
        return (): void => undefined;
      },
      analyzeCapabilityPackage: jest.fn(),
      cancelCapabilityPackageAnalysis: jest.fn(),
    };
    setWindow({ agents });
    signedIn();
    mount(<ShareAgentModal agent={{ ...cloud.stored }} {...DIALOG} />);
    await preflight();
    const reload = async (): Promise<void> => {
      act(() => cloud.changed());
      await preflight();
      await nextTurn();
    };
    return { cloud, agents, reload };
  }

  it('keeps the saved audience when the app reloads the share, and changes that same share next', async () => {
    const { agents, reload, cloud } = await openPreset();
    expect(dialog().existingShare).toBeUndefined();
    await share(ORG_SHARE);
    expect(dialog().existingShare?.audience).toBe('organization');
    await reload();
    expect(dialog().existingShare).toMatchObject({
      audience: 'organization',
      target: { id: 'org-1' },
    });
    const { contentHash } = cloud.shares.get('remote-1') ?? {};
    await share(TEAM_SHARE);
    expect(agents.createShared).toHaveBeenCalledTimes(1);
    expect(agents.updateShared.mock.calls).toMatchObject([
      [{ agentId: 'remote-1', expectedContentHash: contentHash }],
    ]);
    await reload();
    expect(dialog().existingShare?.audience).toBe('team');
  });

  it('shares again under a new share when the old one is gone', async () => {
    const { agents, reload } = await openPreset({
      remoteId: 'remote-gone',
      remoteAccountId: 'acct-1',
      remoteContentHash: 'a'.repeat(64),
    });
    expect(dialog().existingShare).toBeUndefined();
    await share(ORG_SHARE);
    expect(agents.updateShared.mock.calls).toMatchObject([
      [{ agentId: 'remote-gone', expectedContentHash: 'a'.repeat(64) }],
    ]);
    expect(agents.createShared).toHaveBeenCalledTimes(1);
    await reload();
    expect(dialog().existingShare?.audience).toBe('organization');
  });

  it('offers to publish an update only when it knows the shared copy differs', async () => {
    const { cloud, reload } = await openPreset();
    await share(ORG_SHARE);
    await reload();
    const unpublished = (): unknown => {
      expect(dialog().existingShare).toBeDefined();
      return dialog().existingShare?.unpublishedChanges;
    };
    await until(() => unpublished() === false);
    const stored = cloud.stored;
    const shared = cloud.shares.get('remote-1');
    if (!shared) throw new Error('not shared');
    const collectionIds = ['collection-1'];
    const publicShare = {
      externalId: 'public-1',
      pinnedContentHash: 'e'.repeat(64),
      upToDate: false,
      sharePath: '/s/public-1',
      createdAt: AT,
      updatedAt: AT,
    };
    const cases: [
      Partial<AgentModelDefinition>,
      Partial<SharedAgentDetail>,
      true | undefined,
    ][] = [
      [{ instructions: 'Review the diff twice.' }, {}, true],
      [{}, { contentHash: 'f'.repeat(64) }, true],
      [{}, { distributionMode: 'package' }, undefined],
      [
        { pluginSelections: { ...emptyPluginSelections(), collectionIds } },
        {},
        undefined,
      ],
      [{}, { publicShare }, undefined],
    ];
    for (const [local, remote, expected] of cases) {
      cloud.stored = { ...stored, ...local };
      cloud.shares.set('remote-1', { ...shared, ...remote });
      await reload();
      await until(() => unpublished() === expected);
      cloud.stored = stored;
      cloud.shares.set('remote-1', shared);
      await reload();
      await until(() => unpublished() === false);
    }
  });
});

it.each(['refused', 'rejected'])(
  'shows no organization suggestions while a refresh runs or after it is %s',
  async (failure) => {
    function Suggestions(): JSX.Element {
      const rows = useOpenSkillSuggestions(true);
      return <div>{rows?.map((row) => row.title)}</div>;
    }
    const owner = { kind: 'organization', organizationId: 'org-1' };
    const refresh = Promise.withResolvers<{ success: false }>();
    const list = jest
      .fn()
      .mockResolvedValueOnce({
        success: true,
        data: [{ id: 's1', title: 'Team report', owner }],
      })
      .mockReturnValueOnce(refresh.promise);
    let changed: (event: object) => void = () => undefined;
    const onChanged = (callback: typeof changed): (() => void) => {
      changed = callback;
      return () => undefined;
    };
    setWindow({ skillSuggestions: { list, onChanged } });
    const { host } = mount(<Suggestions />);
    await until(() => host.textContent === 'Team report');
    act(() => changed({}));
    expect(host.textContent).toBe('');
    if (failure === 'refused') refresh.resolve({ success: false });
    else refresh.reject(new Error('Disconnected'));
    await nextTurn();
    expect(host.textContent).toBe('');
    expect(useSkillSuggestionStore.getState().suggestions).toEqual([]);
  },
);

it('ends every wait for the skill list, however its loads finish', async () => {
  type Loaded = { success: boolean; data?: unknown[]; error?: string };
  const loads: PromiseWithResolvers<Loaded>[] = [];
  let unreachable: Error | null = null;
  let changed = (): void => undefined;
  const latest: { list: ReturnType<typeof useSkillList> | null } = {
    list: null,
  };
  function List(): null {
    latest.list = useSkillList();
    return null;
  }
  const { appliedGeneration } = useWorkspaceContextStore.getState();
  restore.push(() => useWorkspaceContextStore.setState({ appliedGeneration }));
  useWorkspaceContextStore.setState({ appliedGeneration: 0 });
  mockOrgProjectsEnabled = true;
  setWindow({
    installedItems: undefined,
    skills: {
      loadSkills: (): Promise<Loaded> => {
        const error = unreachable;
        unreachable = null;
        if (error) throw error;
        const load = Promise.withResolvers<Loaded>();
        loads.push(load);
        return load.promise;
      },
      onChanged: (callback: () => void) => {
        changed = callback;
        return (): void => undefined;
      },
    },
  });
  const step = async (work: () => void): Promise<void> => {
    act(work);
    await nextTurn();
  };
  const finish = (load: number, result: Loaded): Promise<void> =>
    step(() => loads.at(load)?.resolve(result));
  const wait = (): { ended: string | null } => {
    const waiting: { ended: string | null } = { ended: null };
    act(() => {
      latest.list?.refreshOrThrow().then(
        () => {
          waiting.ended = 'ok';
        },
        (error: unknown) => {
          waiting.ended = error instanceof Error ? error.message : '';
        },
      );
    });
    return waiting;
  };
  const ok: Loaded = { success: true, data: [] };
  const { render } = mount(<List />);
  await finish(0, ok);

  const superseded = wait();
  act(() => void latest.list?.refresh());
  await finish(1, ok);
  expect(superseded.ended).toBeNull();
  act(() => changed());
  await finish(3, { success: false, error: 'C failed' });
  expect(superseded.ended).toBe('C failed');
  await finish(2, ok);
  expect(latest.list?.error).toBe('C failed');

  const malformed = wait();
  await finish(-1, { success: true, data: [null] });
  expect(malformed.ended).toBeTruthy();
  expect(malformed.ended).toBe(latest.list?.error);

  const replaced = wait();
  unreachable = new Error('bridge failure');
  await step(() => void latest.list?.refresh());
  expect([replaced.ended, latest.list?.loading]).toEqual([
    'bridge failure',
    false,
  ]);
  unreachable = new Error('direct failure');
  const direct = wait();
  await nextTurn();
  expect([direct.ended, latest.list?.loading]).toEqual([
    'direct failure',
    false,
  ]);

  const stale = latest.list?.refresh;
  const switched = wait();
  await step(() => useWorkspaceContextStore.setState({ appliedGeneration: 1 }));
  const loadsAfterSwitch = loads.length;
  act(() => void stale?.());
  expect([switched.ended, loads.length]).toEqual(['ok', loadsAfterSwitch]);
  await finish(-1, ok);
  const closed = wait();
  await step(() => render(<></>));
  expect(closed.ended).toBe('ok');
});
