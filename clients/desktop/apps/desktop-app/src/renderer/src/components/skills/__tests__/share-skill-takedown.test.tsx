/** @jest-environment jsdom */
/**
 * CAN-7226: the skill share dialog commits a package before it updates a
 * linked skill, and that commit refuses a SKILL.md that looks like it holds a
 * secret. A skill shared before the check must still be possible to take
 * down, so "Only me" with the stored text unchanged keeps the cloud's package:
 * no package commit, and exactly one update carrying preservePackage and no
 * package fields. New text, or a wider audience, still commits the package.
 * This drives the real ShareSkillModal share(); only the dialog chrome, link
 * resolution and the preload bridge are replaced.
 */
import {
  act,
  isValidElement,
  type ComponentProps,
  type JSX,
  useMemo,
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
  BotShareView,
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
let reviewedSelection: PackageSelection | null = null;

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

// Built at runtime so no secret-shaped literal is committed. The package
// check passes it; only the shared check refuses it.
const STORED_SKILL = `---\nname: deploy-env\ndescription: Deploys.\n---\nRun with NPM_TOKEN=npm_${'x'.repeat(8)} set.\n`;
const EDITED_SKILL = `${STORED_SKILL}More steps.\n`;
const AT = '2026-11-19T00:00:00.000Z';

const detail = (
  overrides: Partial<SharedSkillDetail> = {},
): SharedSkillDetail => ({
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
  createdBy: { id: 'u1', name: null, email: null },
  createdAt: AT,
  updatedAt: AT,
  canUpdate: true,
  canDelete: true,
  publicShare: null,
  rawSkill: STORED_SKILL,
  ...overrides,
});

interface Bridge {
  readRawSkill: jest.Mock;
  getShared: jest.Mock;
  analyzeCapabilityPackage: jest.Mock;
  commitCapabilityPackage: jest.Mock;
  updateShared: jest.Mock<Promise<unknown>, [request: unknown]>;
  createShared: jest.Mock;
}

let bridge: Bridge;
let root: Root;
let container: HTMLDivElement;

function installBridge(
  localText: string,
  stored: Partial<SharedSkillDetail>,
): void {
  bridge = {
    readRawSkill: jest.fn(() => Promise.resolve(localText)),
    getShared: jest.fn(() => Promise.resolve(detail(stored))),
    analyzeCapabilityPackage: jest.fn(() =>
      Promise.resolve({
        analysisId: 'analysis-1',
        state: 'ready',
        manifest: null,
      }),
    ),
    commitCapabilityPackage: jest.fn(() =>
      Promise.resolve({
        ok: true,
        value: {
          capabilityPackage: { version: 1, digest: 'pp:v1:abc' },
          committedPackageUploadId: 'upload-1',
        },
      }),
    ),
    updateShared: jest.fn<Promise<unknown>, [request: unknown]>(() =>
      Promise.resolve({ ok: true, value: detail({ shareScope: 'private' }) }),
    ),
    createShared: jest.fn(),
  };
  Object.assign(window, { skills: bridge });
}

async function openDialog(
  localText: string,
  stored: Partial<SharedSkillDetail> = {},
  linked = true,
): Promise<DialogProps> {
  installBridge(localText, stored);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root.render(
      <ShareSkillModal
        skill={{
          sourceId: 'custom:app',
          name: 'deploy-env',
          ...(linked
            ? {
                remote: {
                  accountId: 'acct-1',
                  remoteId: 'remote-1',
                  contentHash: 'c'.repeat(64),
                  shareScope: stored.shareScope ?? 'team',
                  sharedAt: AT,
                },
              }
            : {}),
        }}
        onClose={(): void => undefined}
        onOpenAccountSettings={(): void => undefined}
        onShared={(): void => undefined}
      />,
    );
  });
  const first = mockDialogProps;
  if (first === null) throw new Error('dialog not rendered');
  // The dialog's preflight loads the stored copy, as it does before share.
  await act(async () => {
    await first.preflight?.();
  });
  // The reviewed analysis, as the dialog runs it before offering share.
  const port = first.capabilityPackage?.port;
  if (!port) throw new Error('package port missing');
  await act(async () => {
    const analysis = await port.analyze({});
    reviewedSelection = {
      analysisId: analysis.analysisId,
      selectedOptionalResourceIds: [],
      analysis,
    };
  });
  const loaded = mockDialogProps;
  if (loaded === null) throw new Error('dialog not rendered');
  return loaded;
}

/** The selection the dialog reviewed, as its share() receives it. */
function reviewed(): PackageSelection {
  if (reviewedSelection === null) throw new Error('package not analyzed');
  return reviewedSelection;
}

/** The request the one update sent. */
function sentUpdate(): unknown {
  return bridge.updateShared.mock.calls[0]?.[0];
}

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  mockDialogProps = null;
  reviewedSelection = null;
});

describe('taking a stored skill down to "Only me" never commits a package (CAN-7226)', () => {
  it('keeps the stored package: no package commit, one update with preservePackage and no package fields', async () => {
    const dialog = await openDialog(STORED_SKILL);
    await act(async () => {
      await dialog.share({ scope: 'private', packageSelection: reviewed() });
    });
    expect(bridge.commitCapabilityPackage).not.toHaveBeenCalled();
    expect(bridge.updateShared).toHaveBeenCalledTimes(1);
    const sent = sentUpdate();
    expect(sent).toMatchObject({
      skillId: 'remote-1',
      rawSkill: STORED_SKILL,
      shareScope: 'private',
      preservePackage: true,
    });
    expect(sent).not.toHaveProperty('capabilityPackage');
    expect(sent).not.toHaveProperty('committedPackageUploadId');
  });

  it('still commits the package when the text changed', async () => {
    const dialog = await openDialog(EDITED_SKILL);
    await act(async () => {
      await dialog.share({ scope: 'private', packageSelection: reviewed() });
    });
    expect(bridge.commitCapabilityPackage).toHaveBeenCalledTimes(1);
    expect(sentUpdate()).not.toHaveProperty('preservePackage');
  });

  it('still commits the package for a skill that is already private, so its supporting files reach the cloud', async () => {
    const dialog = await openDialog(STORED_SKILL, {
      shareScope: 'private',
      owner: { type: 'user', id: 'u1', name: null },
    });
    await act(async () => {
      await dialog.share({ scope: 'private', packageSelection: reviewed() });
    });
    expect(bridge.commitCapabilityPackage).toHaveBeenCalledTimes(1);
    expect(sentUpdate()).not.toHaveProperty('preservePackage');
  });

  it('still commits the package for a wider audience', async () => {
    const dialog = await openDialog(STORED_SKILL);
    await act(async () => {
      await dialog.share({
        scope: 'organization',
        organizationId: 'org-1',
        packageSelection: reviewed(),
      });
    });
    expect(bridge.commitCapabilityPackage).toHaveBeenCalledTimes(1);
    expect(sentUpdate()).not.toHaveProperty('preservePackage');
  });
});

/**
 * CAN-10116: a first share links the local resource in main, but the open
 * dialog's resource prop keeps the link it opened with. A second audience
 * change in the same dialog must update the share the first one wrote, never
 * create a second one. The cloud fakes mint a fresh id and hash per create,
 * as production does.
 */
const CREATED_HASH = 'd'.repeat(64);
const RECREATED_HASH = 'e'.repeat(64);

/** The dialog's props as they are now, after any re-render. */
function currentDialog(): DialogProps {
  if (mockDialogProps === null) throw new Error('dialog not rendered');
  return mockDialogProps;
}

function renderInRoot(element: JSX.Element): void {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root.render(element);
  });
}

async function analyzeInDialog(): Promise<void> {
  const port = currentDialog().capabilityPackage?.port;
  if (!port) throw new Error('package port missing');
  await act(async () => {
    await currentDialog().preflight?.();
  });
  await act(async () => {
    const analysis = await port.analyze({});
    reviewedSelection = {
      analysisId: analysis.analysisId,
      selectedOptionalResourceIds: [],
      analysis,
    };
  });
}

async function shareTo(scope: 'organization' | 'team'): Promise<void> {
  await act(async () => {
    await currentDialog().share({
      scope,
      ...(scope === 'organization'
        ? { organizationId: 'org-1' }
        : { teamId: 'team-1' }),
      packageSelection: reviewed(),
    });
  });
}

const collectionDetail = (
  overrides: Partial<SharedCollectionDetail> = {},
): SharedCollectionDetail => ({
  id: 'collection-new',
  name: 'Ops kit',
  description: 'Ops.',
  contentHash: CREATED_HASH,
  itemCounts: { skills: 0, plugins: 0, customSkills: 0 },
  shareScope: 'organization',
  owner: {
    type: 'organization',
    id: 'org-1',
    name: 'Org',
  },
  createdBy: { id: 'acct-1', name: null, email: null },
  createdAt: AT,
  updatedAt: AT,
  canUpdate: true,
  canDelete: true,
  publicShare: null,
  rawCollection: 'name: Ops kit\n',
  collection: { version: 1, name: 'Ops kit', description: 'Ops.', items: [] },
  customSkills: [],
  ...overrides,
});

const pipelineDetail = (
  overrides: Partial<SharedPipelineDetail> = {},
): SharedPipelineDetail => ({
  id: 'pipeline-new',
  name: 'Deploy',
  description: 'Deploys.',
  icon: 'rocket',
  version: '1',
  triggerTypes: ['dispatch'],
  createdBy: { id: 'acct-1', name: 'Me' },
  shareScope: 'organization',
  createdAt: AT,
  updatedAt: AT,
  canUpdate: true,
  canDelete: true,
  publicShare: null,
  rawPipeline: 'name: Deploy\n',
  contentHash: CREATED_HASH,
  ...overrides,
});

const PACKAGE_ANALYSIS = {
  analysisId: 'analysis-1',
  state: 'ready',
  manifest: null,
};
const COMMITTED_PACKAGE = {
  ok: true,
  value: {
    capabilityPackage: { version: 1, digest: 'pp:v1:abc' },
    committedPackageUploadId: 'upload-1',
  },
};

describe('a second change in one open Share dialog updates the share the first one made (CAN-10116)', () => {
  it('skill: shares once, then updates that share', async () => {
    await openDialog(STORED_SKILL, {}, false);
    bridge.createShared.mockResolvedValue({
      ok: true,
      value: detail({
        id: 'remote-new',
        contentHash: CREATED_HASH,
        shareScope: 'organization',
      }),
    });
    await shareTo('organization');
    await shareTo('team');
    expect(bridge.createShared).toHaveBeenCalledTimes(1);
    expect(bridge.updateShared).toHaveBeenCalledTimes(1);
    expect(sentUpdate()).toMatchObject({
      skillId: 'remote-new',
      expectedContentHash: CREATED_HASH,
      shareScope: 'team',
    });
  });

  it('skill: after a 404 recreate, the next change updates the new share, not the missing one', async () => {
    await openDialog(STORED_SKILL);
    Object.assign(window, {
      api: {
        loadCanopyCloudAccount: (): Promise<unknown> =>
          Promise.resolve({ account: { id: 'acct-1' } }),
      },
    });
    bridge.updateShared.mockRejectedValueOnce(
      Object.assign(new Error('Not found'), { status: 404 }),
    );
    bridge.createShared.mockResolvedValue({
      ok: true,
      value: detail({
        id: 'remote-new',
        contentHash: RECREATED_HASH,
        shareScope: 'organization',
      }),
    });
    await shareTo('organization');
    await shareTo('team');
    expect(bridge.createShared).toHaveBeenCalledTimes(1);
    expect(bridge.updateShared).toHaveBeenCalledTimes(2);
    expect(bridge.updateShared.mock.calls[1]?.[0]).toMatchObject({
      skillId: 'remote-new',
      expectedContentHash: RECREATED_HASH,
    });
  });

  it('collection: shares once, then updates that share', async () => {
    const collections = {
      getShared: jest.fn(),
      analyzeCapabilityPackage: jest.fn(() =>
        Promise.resolve(PACKAGE_ANALYSIS),
      ),
      cancelCapabilityPackageAnalysis: jest.fn(),
      commitCapabilityPackage: jest.fn(() =>
        Promise.resolve(COMMITTED_PACKAGE),
      ),
      createShared: jest.fn(() =>
        Promise.resolve({ ok: true, value: collectionDetail() }),
      ),
      updateShared: jest.fn<Promise<unknown>, [request: unknown]>(() =>
        Promise.resolve({
          ok: true,
          value: collectionDetail({
            shareScope: 'team',
            contentHash: RECREATED_HASH,
          }),
        }),
      ),
    };
    Object.assign(window, {
      collections,
      skills: {
        loadSkills: (): Promise<unknown> =>
          Promise.resolve({ success: true, data: [] }),
      },
      plugins: {
        loadMarketplaces: (): Promise<unknown> =>
          Promise.resolve({ success: true, data: { marketplaces: [] } }),
      },
    });
    const collection: CollectionConfig = {
      id: 'collection-local',
      name: 'Ops kit',
      description: 'Ops.',
      skills: [],
      plugins: [],
      mcpServers: [],
      updatedAt: AT,
    };
    renderInRoot(
      <ShareCollectionModal
        collection={collection}
        onClose={(): void => undefined}
        onOpenAccountSettings={(): void => undefined}
        onShared={(): void => undefined}
      />,
    );
    await analyzeInDialog();
    await shareTo('organization');
    await shareTo('team');
    expect(collections.createShared).toHaveBeenCalledTimes(1);
    expect(collections.updateShared).toHaveBeenCalledTimes(1);
    expect(collections.updateShared.mock.calls[0]?.[0]).toMatchObject({
      collectionId: 'collection-new',
      expectedContentHash: CREATED_HASH,
    });
  });

  it('pipeline: shares once, then updates that share', async () => {
    // Main deletes an analysis once a share uses it, so the dialog's next
    // share in the same dialog runs a fresh one (the re-review a refused
    // reuse starts).
    let analyses = 0;
    const used = new Set<string>();
    const createSharedPackaged = jest.fn<
      Promise<unknown>,
      [request: { analysisId: string }]
    >((request) => {
      if (used.has(request.analysisId))
        return Promise.resolve({
          success: false,
          error: 'Workflow unavailable (unknown-provenance)',
        });
      used.add(request.analysisId);
      return Promise.resolve({ success: true, data: pipelineDetail() });
    });
    Object.assign(window, {
      pipelines: {
        getShared: jest.fn(),
        analyzePackage: jest.fn(() =>
          Promise.resolve({
            success: true,
            data: {
              ...PACKAGE_ANALYSIS,
              analysisId: `analysis-${String(++analyses)}`,
              pipelineContentHash: CREATED_HASH,
            },
          }),
        ),
        cancelPackageAnalysis: jest.fn(),
        createSharedPackaged,
      },
    });
    const info: PipelineInfo = {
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
    renderInRoot(
      <SharePipelineModal
        pipeline={{ name: 'Deploy', on: 'dispatch', jobs: {} }}
        localPipelineInfo={info}
        onClose={(): void => undefined}
        onOpenAccountSettings={(): void => undefined}
        onShared={(): void => undefined}
      />,
    );
    await analyzeInDialog();
    await shareTo('organization');
    await analyzeInDialog();
    await shareTo('team');
    expect(createSharedPackaged).toHaveBeenCalledTimes(2);
    expect(createSharedPackaged.mock.calls[0]?.[0]).not.toHaveProperty(
      'remoteId',
    );
    expect(createSharedPackaged.mock.calls[1]?.[0]).toMatchObject({
      remoteId: 'pipeline-new',
      expectedContentHash: CREATED_HASH,
    });
  });
});

/**
 * CAN-10122: main deletes a workflow analysis once a share used it. The share
 * panel's package state, given the workflow dialog's own port, never selects
 * a used analysis again: it analyzes afresh, so a second audience change in
 * one open dialog is a second update, never an "owner couldn't be confirmed"
 * refusal. A port whose analyses outlive a share keeps its analysis.
 */
describe('a workflow analysis a share used is never sent again (CAN-10122)', () => {
  let pkg: CapabilityPackageShareState | null = null;
  function current(): CapabilityPackageShareState {
    if (pkg === null) throw new Error('package state not rendered');
    return pkg;
  }
  /** The shared panel's package state over the dialog's own port. */
  function PackageState({ singleUse }: { singleUse: boolean }): null {
    const hostPort = mockDialogProps?.capabilityPackage?.port ?? null;
    // The workflow dialog's own port as it is; the other case drops its
    // flag to stand for a host whose analyses outlive a share.
    const port = useMemo(
      () =>
        hostPort === null || singleUse
          ? hostPort
          : { ...hostPort, singleUseAnalyses: false },
      [hostPort, singleUse],
    );
    pkg = useCapabilityPackageShare({ port, enabled: port !== null });
    return null;
  }
  async function untilSelected(): Promise<string> {
    for (let turn = 0; turn < 50 && !current().selection(); turn += 1)
      await act(() => Promise.resolve());
    const selection = current().selection();
    if (!selection) throw new Error('no analysis selected');
    return selection.analysisId;
  }

  function renderWorkflow(singleUse: boolean): {
    analyzePackage: jest.Mock;
    createSharedPackaged: jest.Mock<
      Promise<unknown>,
      [request: { analysisId: string; remoteId?: string }]
    >;
  } {
    let analyses = 0;
    const used = new Set<string>();
    const createSharedPackaged = jest.fn<
      Promise<unknown>,
      [request: { analysisId: string; remoteId?: string }]
    >((request) => {
      if (used.has(request.analysisId))
        return Promise.resolve({
          success: false,
          error: 'Workflow unavailable (unknown-provenance)',
        });
      used.add(request.analysisId);
      return Promise.resolve({ success: true, data: pipelineDetail() });
    });
    const analyzePackage = jest.fn(() =>
      Promise.resolve({
        success: true,
        data: {
          ...PACKAGE_ANALYSIS,
          analysisId: `analysis-${String(++analyses)}`,
          pipelineContentHash: CREATED_HASH,
          blockers: [],
          expiresAt: '2999-01-01T00:00:00.000Z',
        },
      }),
    );
    Object.assign(window, {
      pipelines: {
        getShared: jest.fn(),
        analyzePackage,
        cancelPackageAnalysis: jest.fn(() => Promise.resolve()),
        createSharedPackaged,
      },
    });
    renderInRoot(
      <>
        <SharePipelineModal
          pipeline={{ name: 'Deploy', on: 'dispatch', jobs: {} }}
          localPipelineInfo={{
            id: 'pipeline-local',
            name: 'Deploy',
            filename: 'deploy.yaml',
            description: 'Deploys.',
            icon: 'rocket',
            createdAt: AT,
            updatedAt: AT,
            source: 'user',
            readonly: false,
          }}
          onClose={(): void => undefined}
          onOpenAccountSettings={(): void => undefined}
          onShared={(): void => undefined}
        />
        <PackageState singleUse={singleUse} />
      </>,
    );
    return { analyzePackage, createSharedPackaged };
  }

  async function shareWith(
    scope: 'organization' | 'team',
    analysisId: string,
  ): Promise<void> {
    const selection = current().selection();
    if (selection?.analysisId !== analysisId)
      throw new Error('selection changed');
    await act(async () => {
      await currentDialog().share({
        scope,
        ...(scope === 'organization'
          ? { organizationId: 'org-1' }
          : { teamId: 'team-1' }),
        packageSelection: selection,
      });
    });
    // As the share panel does once a share returns.
    act(() => current().consume(analysisId));
  }

  afterEach(() => {
    pkg = null;
  });

  it('a second change in one open dialog shares a fresh analysis and updates the first share', async () => {
    const { createSharedPackaged } = renderWorkflow(true);
    expect(currentDialog().capabilityPackage?.port?.singleUseAnalyses).toBe(
      true,
    );
    const first = await untilSelected();
    await shareWith('organization', first);
    // The used analysis is never selected again, and Share waits for the
    // fresh one.
    expect(current().selection()?.analysisId).not.toBe(first);
    expect(current().blocked).toBe(true);
    const second = await untilSelected();
    expect(second).not.toBe(first);
    expect(current().consumed).toBe(false);
    await shareWith('team', second);
    expect(createSharedPackaged).toHaveBeenCalledTimes(2);
    expect(createSharedPackaged.mock.calls[1]?.[0]).toMatchObject({
      analysisId: second,
      remoteId: 'pipeline-new',
    });
  });

  it('a port whose analyses outlive a share keeps its analysis', async () => {
    const { analyzePackage } = renderWorkflow(false);
    const first = await untilSelected();
    await shareWith('organization', first);
    expect(current().selection()?.analysisId).toBe(first);
    expect(current().consumed).toBe(false);
    expect(analyzePackage).toHaveBeenCalledTimes(1);
  });
});

/**
 * CAN-9777: the Bot share dialog keeps the share a publish returned until a
 * read that succeeds replaces it, so a failed refresh never hides Stop
 * sharing, and a refusal shows beside the review it applies to.
 */
const BOT_SHARE: BotShareView = {
  sharedBotId: 'shared-bot-1',
  audience: 'public',
  publishedAt: AT,
  includePlugins: false,
  includeRoutines: false,
  link: null,
};

const botState = (share: BotShareView | null): BotShareState => ({
  share,
  remote: { status: 'none' },
  include: { plugins: false, routines: false },
  currentContentHash: 'b'.repeat(64),
  changedSinceShared: false,
  document: {
    version: 1,
    id: 'bot-1',
    name: 'Helper',
    description: null,
    glyph: { kind: 'default' },
    instructions: 'Help.',
    plugins: [],
    routines: [],
  },
  excluded: [],
  screening: { blocked: [], warnings: [] },
});

interface BotBridge {
  shareGetState: jest.Mock<Promise<BotShareState>, [request: unknown]>;
  sharePublish: jest.Mock<Promise<BotSharePublishResponse>, [request: unknown]>;
  shareStop: jest.Mock;
}

function renderBotDialog(bots: BotBridge): void {
  Object.assign(window, { api: { bots } });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root.render(
      <ShareBotDialog
        botId="bot-1"
        botName="Helper"
        onClose={(): void => undefined}
        onOpenAccountSettings={(): void => undefined}
      />,
    );
  });
}

function dialogProps(): DialogProps {
  if (mockDialogProps === null) throw new Error('dialog not rendered');
  return mockDialogProps;
}

/** Waits for the dialog's next render to show an outcome. */
async function until(shows: (props: DialogProps) => boolean): Promise<void> {
  for (let turn = 0; turn < 50 && !shows(dialogProps()); turn += 1)
    await act(() => Promise.resolve());
  expect(shows(dialogProps())).toBe(true);
}

describe('the Bot share dialog keeps the share it knows until a read replaces it (CAN-9777)', () => {
  it('keeps Stop sharing after a publish whose link failed is followed by a failed refresh, and drops it when a later read shows no share', async () => {
    const bots: BotBridge = {
      shareGetState: jest.fn<Promise<BotShareState>, [request: unknown]>(() =>
        Promise.resolve(botState(null)),
      ),
      sharePublish: jest.fn<
        Promise<BotSharePublishResponse>,
        [request: unknown]
      >(() =>
        Promise.resolve({ ok: true, share: BOT_SHARE, publicLinkFailed: true }),
      ),
      shareStop: jest.fn(),
    };
    renderBotDialog(bots);
    await act(async () => {
      await dialogProps().preflight?.();
    });
    await until((props) => props.accountId === 'acct-1');
    expect(dialogProps().stopSharing).toBeUndefined();

    // The refresh after the publish can't read the share.
    bots.shareGetState.mockImplementation(() =>
      Promise.reject(new Error('offline')),
    );
    let outcome: unknown;
    await act(async () => {
      outcome = await dialogProps().share({ scope: 'public' });
    });
    expect(outcome).toEqual({ publicLinkFailed: true });
    expect(bots.shareGetState).toHaveBeenCalledTimes(2);
    expect(dialogProps().stopSharing).toBeDefined();
    expect(dialogProps().existingShare).toMatchObject({ audience: 'public' });

    // A read that succeeds and shows no share: the share is gone.
    bots.shareGetState.mockImplementation(() =>
      Promise.resolve(botState(null)),
    );
    await act(async () => {
      await dialogProps().preflight?.();
    });
    await until((props) => props.stopSharing === undefined);
    expect(dialogProps().existingShare).toBeUndefined();
  });
});

describe('a share refusal shows beside the review it applies to (CAN-9777)', () => {
  const REFUSED = 'This Bot changed since you reviewed it. Review it again.';
  let setRevision: (revision: string) => void = () => undefined;
  let refuse: (error: Error) => void = () => undefined;

  /** A host whose share the test refuses, as the Bot dialog's main does. */
  function Host(): JSX.Element {
    const [revision, set] = useState('review-1');
    setRevision = set;
    const access: ShareAccess = { kind: 'none' };
    return (
      <SharePanel
        resourceNoun="Bot"
        testIdPrefix="share-bot"
        title="Helper"
        access={access}
        link={null}
        options={{
          status: 'ready',
          account: null,
          options: [
            {
              access: { kind: 'public' },
              label: 'Anyone with the link',
              description: 'Anyone with the link can view.',
            },
          ],
        }}
        onChangeAccess={(): Promise<never> =>
          new Promise<never>((_resolve, reject) => {
            refuse = reject;
          })
        }
        reviewRevision={revision}
        copyText={(): Promise<boolean> => Promise.resolve(true)}
        onClose={(): void => undefined}
      />
    );
  }

  const byTestId = (id: string): HTMLElement | null =>
    document.querySelector<HTMLElement>(`[data-testid="${id}"]`);

  /** Waits for an element to show, then clicks it. */
  async function click(id: string): Promise<void> {
    for (let turn = 0; turn < 50 && byTestId(id) === null; turn += 1)
      await act(() => Promise.resolve());
    const element = byTestId(id);
    if (element === null) throw new Error(`${id} not shown`);
    await act(async () => {
      element.click();
      await Promise.resolve();
    });
  }

  async function confirmPublic(): Promise<void> {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root.render(<Host />);
    });
    await click('share-bot-general-access');
    await click('share-bot-option-public');
    await click('share-bot-public-confirm-action');
  }

  /** The refusal reaches the panel before the refreshed review renders. */
  async function refuseAfterRefresh(review: string | null): Promise<void> {
    await act(async () => {
      if (review !== null) setRevision(review);
      refuse(new Error(REFUSED));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  it('keeps the content_changed message after the refresh closes the confirmation, and drops it when a newer review replaces that one', async () => {
    await confirmPublic();
    await refuseAfterRefresh('review-2');
    expect(byTestId('share-bot-public-confirm')).toBeNull();
    expect(byTestId('share-bot-error')?.textContent).toBe(REFUSED);

    // The Bot changes again: the refusal was for the review before.
    await act(async () => {
      setRevision('review-3');
      await Promise.resolve();
    });
    expect(byTestId('share-bot-error')).toBeNull();
  });

  it('drops a refusal shown on the confirmation when a newer review closes it', async () => {
    // The refresh failed: the review stays, and so does the confirmation.
    await confirmPublic();
    await refuseAfterRefresh(null);
    expect(byTestId('share-bot-public-confirm')?.textContent).toContain(
      REFUSED,
    );

    await act(async () => {
      setRevision('review-2');
      await Promise.resolve();
    });
    expect(byTestId('share-bot-public-confirm')).toBeNull();
    expect(byTestId('share-bot-error')).toBeNull();
  });
});

describe('staged access: pick, then Share; once shared, Stop sharing (CAN-10035)', () => {
  const TEAM: ShareAccessChoice = {
    kind: 'team',
    target: { id: 'team-1', name: 'Design' },
  };
  const ORG: ShareAccessChoice = {
    kind: 'organization',
    target: { id: 'org-1', name: 'Acme' },
  };
  let sent: ShareAccess[] = [];
  let stops = 0;
  let setRevision: (revision: string) => void = () => undefined;

  /** A staged host whose share and stop land at once, as the Bot's do. */
  function Host({ initial }: { readonly initial: ShareAccess }): JSX.Element {
    const [access, setAccess] = useState<ShareAccess>(initial);
    const [revision, set] = useState('review-1');
    setRevision = set;
    return (
      <SharePanel
        resourceNoun="Bot"
        testIdPrefix="share-bot"
        title="Helper"
        stagedAccess
        access={access}
        link={access.kind === 'none' ? null : 'https://cloud.example/s/bot'}
        options={{
          status: 'ready',
          account: null,
          options: [
            { access: TEAM, label: 'Design', description: 'Members of Design' },
            { access: ORG, label: 'Acme', description: 'Everyone at Acme' },
          ],
        }}
        onChangeAccess={(next): Promise<{ readonly link: string | null }> => {
          sent = [...sent, next];
          setAccess(next);
          return Promise.resolve({ link: 'https://cloud.example/s/bot' });
        }}
        // As ShareResourceDialog does: Stop sharing only once shared.
        {...(access.kind === 'none'
          ? {}
          : {
              stopSharing: {
                body: 'The link stops working.',
                onStop: (): Promise<void> => {
                  stops += 1;
                  setAccess({ kind: 'none' });
                  return Promise.resolve();
                },
              },
            })}
        reviewRevision={revision}
        copyText={(): Promise<boolean> => Promise.resolve(true)}
        onClose={(): void => undefined}
      />
    );
  }

  const byTestId = (id: string): HTMLElement | null =>
    document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  const primary = (): HTMLButtonElement | null =>
    document.querySelector<HTMLButtonElement>(
      '[data-testid="share-bot-primary"]',
    );

  /** Waits, bounded, for an outcome; fails if it never comes. */
  async function until(check: () => boolean): Promise<void> {
    for (let turn = 0; turn < 50 && !check(); turn += 1)
      await act(() => Promise.resolve());
    expect(check()).toBe(true);
  }

  async function click(id: string): Promise<void> {
    await until(() => byTestId(id) !== null);
    await act(async () => {
      byTestId(id)?.click();
      await Promise.resolve();
    });
  }

  async function pickAccess(key: string): Promise<void> {
    await click('share-bot-general-access');
    await click(`share-bot-option-${key}`);
  }

  function mount(initial: ShareAccess): void {
    sent = [];
    stops = 0;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root.render(<Host initial={initial} />);
    });
  }

  it('a staged change does not publish; Share publishes it; once shared the button reads Stop sharing', async () => {
    mount({ kind: 'none' });
    // Nothing picked yet: Share, disabled. No status line, Open or ⚙.
    expect(primary()?.textContent).toBe('Share');
    expect(primary()?.disabled).toBe(true);
    expect(byTestId('share-bot-status')).toBeNull();
    expect(byTestId('share-bot-settings')).toBeNull();

    await pickAccess('team:team-1');
    expect(sent).toEqual([]);
    expect(byTestId('share-bot-panel')?.dataset.access).toBe('none');
    expect(byTestId('share-bot-panel')?.dataset.staged).toBe('team:team-1');
    expect(byTestId('share-bot-general-access-description')?.textContent).toBe(
      'Press Share to apply.',
    );
    expect(primary()?.textContent).toBe('Share');
    expect(primary()?.disabled).toBe(false);

    // A newer review drops the pick (rule S3); pick again.
    await act(async () => {
      setRevision('review-2');
      await Promise.resolve();
    });
    expect(byTestId('share-bot-panel')?.dataset.staged).toBeUndefined();
    expect(primary()?.disabled).toBe(true);
    await pickAccess('team:team-1');

    await click('share-bot-primary');
    await until(() => primary()?.dataset.action === 'stop');
    expect(sent).toEqual([TEAM]);
    expect(primary()?.textContent).toBe('Stop sharing');
    expect(byTestId('share-bot-open')).toBeNull();
    expect(byTestId('share-bot-copy-link')).not.toBeNull();
  });

  it('an access change on a shared Bot shows Share; Stop sharing asks before it stops', async () => {
    mount(TEAM);
    expect(primary()?.textContent).toBe('Stop sharing');

    await pickAccess('organization:org-1');
    expect(sent).toEqual([]);
    expect(primary()?.textContent).toBe('Share');
    expect(primary()?.disabled).toBe(false);

    // Picking the current access again clears the change.
    await pickAccess('team:team-1');
    expect(primary()?.textContent).toBe('Stop sharing');

    // Share applies the new access; it never stops the share.
    await pickAccess('organization:org-1');
    await click('share-bot-primary');
    await until(() => primary()?.dataset.action === 'stop');
    expect(sent).toEqual([ORG]);
    expect(stops).toBe(0);
    expect(byTestId('share-bot-settings')).toBeNull();

    await click('share-bot-primary');
    await until(() => byTestId('share-bot-stop-confirm') !== null);
    expect(stops).toBe(0);
    await click('share-bot-stop-confirm-action');
    await until(() => stops === 1);
    expect(sent).toEqual([ORG]);
  });
});

describe('Fix and Fix all rewrite flagged lines, saved only on Apply (CAN-10030)', () => {
  const LINES = [
    '# Helper',
    'Read /Users/ana/a.md first.',
    'Logs live in /Users/ana/logs.',
    'Notes live in /Users/ana/notes.',
  ];
  const FIXED: Readonly<Record<number, string | null>> = {
    2: 'Read the plan in <your project folder> first.',
    3: 'Logs live in <your logs folder>.',
    4: null,
  };
  let file = { content: LINES.join('\n'), revision: 'rev-1' };
  let saves: { content: string; revision: string }[] = [];
  let fixRequests: BotShareFixRequest[] = [];
  let probe: BotShareFixResponse = { ok: true, revision: '', proposals: [] };
  let fixRoot: Root | null = null;

  afterEach(() => {
    if (fixRoot !== null) act(() => fixRoot?.unmount());
    fixRoot = null;
  });

  function stateOf(content: string): BotShareState {
    const base = botState(null);
    const document = { ...base.document, instructions: content };
    return { ...base, document, screening: screenSharedBotContent(document) };
  }

  function mountFix(): void {
    file = { content: LINES.join('\n'), revision: 'rev-1' };
    saves = [];
    fixRequests = [];
    renderBotDialog({
      shareGetState: jest.fn<Promise<BotShareState>, [request: unknown]>(() =>
        Promise.resolve(stateOf(file.content)),
      ),
      sharePublish: jest.fn<
        Promise<BotSharePublishResponse>,
        [request: unknown]
      >(),
      shareStop: jest.fn(),
      ...{
        shareFixLines: (
          request: BotShareFixRequest,
        ): Promise<BotShareFixResponse> => {
          fixRequests = [...fixRequests, request];
          const lines = file.content.split('\n');
          return Promise.resolve(
            request.lines.length === 0
              ? probe
              : {
                  ok: true,
                  revision: file.revision,
                  proposals: request.lines.map((line) => ({
                    line,
                    before: lines[line - 1] ?? '',
                    after: FIXED[line] ?? null,
                  })),
                },
          );
        },
        loadSettings: (): Promise<{
          instructions: { content: string; revision: string };
        }> => Promise.resolve({ instructions: { ...file } }),
        // As main's: a stale revision is refused, and every save moves it.
        saveSettings: (request: {
          content: string;
          revision: string;
        }): Promise<{ kind: string; revision: string }> => {
          if (request.revision !== file.revision)
            return Promise.reject(new Error('conflict'));
          saves = [...saves, request];
          file = {
            content: request.content,
            revision: `rev-${String(saves.length + 1)}`,
          };
          return Promise.resolve({
            kind: 'instructions',
            revision: file.revision,
          });
        },
      },
    });
  }

  /** The preview body with the dialog's latest props, as Review opens it. */
  function show(): void {
    const options = dialogProps().extraOptions;
    if (!isValidElement<BotShareContentsProps>(options)) return;
    if (fixRoot === null) {
      const host = document.createElement('div');
      container.appendChild(host);
      fixRoot = createRoot(host);
    }
    const root = fixRoot;
    act(() => {
      root.render(<BotSharePreviewBody {...options.props} />);
    });
  }

  const all = (id: string): HTMLElement[] => [
    ...document.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`),
  ];

  /** Waits, bounded, for an outcome; fails if it never comes. */
  async function settle(check: () => boolean): Promise<void> {
    for (let turn = 0; turn < 50 && !check(); turn += 1) {
      await act(() => Promise.resolve());
      show();
    }
    expect(check()).toBe(true);
  }

  async function press(element: HTMLElement | undefined): Promise<void> {
    await act(async () => {
      element?.click();
      await Promise.resolve();
    });
  }

  async function open(): Promise<void> {
    mountFix();
    await act(async () => {
      await dialogProps().preflight?.();
    });
    await settle(() => all('bot-share-fix').length === 3);
  }

  it('sends nothing before a click; one Fix previews its line and Apply saves only that line', async () => {
    probe = { ok: true, revision: '', proposals: [] };
    await open();
    // Only the check, which carries no instruction text.
    expect(fixRequests.map(({ lines }) => lines)).toEqual([[]]);
    await press(all('bot-share-fix').find((b) => b.dataset['line'] === '2'));
    await settle(() => all('bot-share-fix-proposal').length === 1);
    expect(fixRequests.at(-1)?.lines).toEqual([2]);
    expect(all('bot-share-fix-before')[0]?.textContent).toBe(LINES[1]);
    expect(all('bot-share-fix-after')[0]?.textContent).toBe(FIXED[2]);
    expect(saves).toEqual([]);
    await press(all('bot-share-fix-apply')[0]);
    await settle(() => all('bot-share-fix').length === 2);
    expect(saves).toEqual([
      {
        botId: 'bot-1',
        kind: 'instructions',
        content: [LINES[0], FIXED[2], LINES[2], LINES[3]].join('\n'),
        revision: 'rev-1',
      },
    ]);
  });

  it('Fix all sends the three rows; the one that still fails shows and is not saved', async () => {
    await open();
    await press(all('bot-share-fix-all')[0]);
    await settle(() => all('bot-share-fix-proposal').length === 3);
    expect(fixRequests.at(-1)?.lines).toEqual([2, 3, 4]);
    expect(
      all('bot-share-fix-proposal').map((row) => row.dataset['fixed']),
    ).toEqual(['true', 'true', 'false']);
    expect(document.body.textContent).toContain(BOT_SHARE_COPY.fixCouldNot);
    await press(all('bot-share-fix-apply')[0]);
    await settle(() => all('bot-share-fix').length === 1);
    expect(saves.map(({ content }) => content)).toEqual([
      [LINES[0], FIXED[2], FIXED[3], LINES[3]].join('\n'),
    ]);
  });

  it('a concurrent edit refuses the save: nothing is written', async () => {
    await open();
    await press(all('bot-share-fix').find((b) => b.dataset['line'] === '3'));
    await settle(() => all('bot-share-fix-proposal').length === 1);
    // Edited elsewhere after main read it.
    file = { content: `${file.content}\nMore.`, revision: 'rev-elsewhere' };
    await press(all('bot-share-fix-apply')[0]);
    await settle(() => all('bot-share-fix-error').length === 1);
    expect(all('bot-share-fix-error')[0]?.textContent).toContain(
      BOT_SHARE_COPY.fixChanged,
    );
    expect(saves).toEqual([]);
  });

  it('with no model, Fix and Fix all are disabled and say why', async () => {
    probe = { ok: false, reason: 'no_access' };
    await open();
    await settle(() => all('bot-share-fix-unavailable').length === 1);
    expect(all('bot-share-fix-unavailable')[0]?.textContent).toBe(
      BOT_SHARE_COPY.fixErrors.no_access,
    );
    expect(
      [...all('bot-share-fix'), ...all('bot-share-fix-all')].every(
        (button) => button instanceof HTMLButtonElement && button.disabled,
      ),
    ).toBe(true);
    await press(all('bot-share-fix-all')[0]);
    expect(fixRequests.map(({ lines }) => lines)).toEqual([[]]);
    probe = { ok: true, revision: '', proposals: [] };
  });
});

describe('a model preset share keeps the audience it saved (CAN-10113)', () => {
  const PRESET_ID = 'preset-1';
  // Main's agent definitions store, as `agents.get` reads it. A share writes
  // its link here before it replies, as the daemon's writeRemoteMetadata does.
  let stored: AgentModelDefinition;
  let changed: (() => void) | null = null;
  let created = 0;
  interface SaveRequest {
    readonly shareScope?: SharedAgentDetail['shareScope'];
    readonly teamId?: string;
    readonly organizationId?: string;
  }

  type UpdateRequest = SaveRequest & { readonly agentId: string };
  let agents: {
    get: jest.Mock;
    getShared: jest.Mock;
    createShared: jest.Mock;
    updateShared: jest.Mock<
      Promise<{ ok: true; value: SharedAgentDetail }>,
      [request: UpdateRequest]
    >;
    onChanged: jest.Mock;
    analyzeCapabilityPackage: jest.Mock;
    cancelCapabilityPackageAnalysis: jest.Mock;
  };
  const shares = new Map<string, SharedAgentDetail>();

  // Each share's own hash, so a test can tell which share a hash came from.
  const hashOf = (remoteId: string): string => remoteId.padEnd(64, '0');
  // CAN-10117: the hash the cloud computes, of the document it stored.
  let realHashes = false;
  const cloudHashOf = (document: SharedAgentDocument): string =>
    createHash('sha256')
      .update(serializeSharedAgentForHash(document))
      .digest('hex');

  const preset = (): AgentModelDefinition => ({
    id: PRESET_ID,
    name: 'Reviewer',
    baseModel: 'sonnet',
    instructions: 'Review the diff.',
    pluginSelections: emptyPluginSelections(),
    createdAt: AT,
    updatedAt: AT,
  });

  const ownerFor = (request: SaveRequest): SharedAgentDetail['owner'] =>
    request.shareScope === 'team'
      ? {
          type: 'team',
          id: request.teamId ?? 'team-1',
          name: 'Design',
          organization: { id: 'org-1', name: 'Acme' },
        }
      : {
          type: 'organization',
          id: request.organizationId ?? 'org-1',
          name: 'Acme',
        };

  function save(
    remoteId: string,
    request: SaveRequest,
  ): { ok: true; value: SharedAgentDetail } {
    // The daemon publishes main's stored definition.
    const sent: SharedAgentDocument = {
      version: 1,
      id: stored.id,
      name: stored.name,
      baseModel: stored.baseModel,
      instructions: stored.instructions,
      plugins: [],
    };
    const value: SharedAgentDetail = {
      id: remoteId,
      name: 'Reviewer',
      modelId: `agent:${remoteId}`,
      baseModel: 'sonnet',
      instructionsPreview: 'Review the diff.',
      contentHash: realHashes ? cloudHashOf(sent) : hashOf(remoteId),
      shareScope: request.shareScope ?? 'organization',
      owner: ownerFor(request),
      createdAt: AT,
      updatedAt: AT,
      createdBy: { id: 'acct-1', name: null, email: null },
      canUpdate: true,
      canDelete: true,
      publicShare: null,
      agent: sent,
    };
    shares.set(remoteId, value);
    stored = {
      ...stored,
      remoteId,
      remoteAccountId: 'acct-1',
      remoteContentHash: value.contentHash,
    };
    return { ok: true, value };
  }

  async function open(
    linkedTo?: string,
    options: { readonly realHashes?: boolean } = {},
  ): Promise<DialogProps> {
    realHashes = options.realHashes === true;
    const link =
      linkedTo === undefined
        ? {}
        : {
            remoteId: linkedTo,
            remoteAccountId: 'acct-1',
            remoteContentHash: hashOf(linkedTo),
          };
    stored = { ...preset(), ...link };
    changed = null;
    created = 0;
    shares.clear();
    agents = {
      // A fresh object per read, as IPC answers.
      get: jest.fn((id: string) =>
        Promise.resolve(id === stored.id ? { ...stored } : null),
      ),
      getShared: jest.fn((id: string) => {
        const found = shares.get(id);
        return found
          ? Promise.resolve(found)
          : Promise.reject(Object.assign(new Error('gone'), { status: 404 }));
      }),
      // Every create is a new cloud share with its own id.
      createShared: jest.fn((request: SaveRequest) =>
        Promise.resolve(save(`remote-${++created}`, request)),
      ),
      updateShared: jest.fn((request: UpdateRequest) =>
        shares.has(request.agentId)
          ? Promise.resolve(save(request.agentId, request))
          : Promise.reject(Object.assign(new Error('gone'), { status: 404 })),
      ),
      onChanged: jest.fn((callback: () => void) => {
        changed = callback;
        return (): void => undefined;
      }),
      analyzeCapabilityPackage: jest.fn(),
      cancelCapabilityPackageAnalysis: jest.fn(),
    };
    Object.assign(window, { agents });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    // The snapshot the dialog opens with, linked as main had it then.
    const snapshot = { ...preset(), ...link };
    act(() => {
      root.render(
        <ShareAgentModal
          agent={snapshot}
          onClose={(): void => undefined}
          onOpenAccountSettings={(): void => undefined}
          onShared={(): void => undefined}
        />,
      );
    });
    await act(async () => {
      await dialog().preflight?.();
    });
    return dialog();
  }

  function dialog(): DialogProps {
    if (mockDialogProps === null) throw new Error('dialog not rendered');
    return mockDialogProps;
  }

  /** Main's change broadcast, then the preflight the dialog re-runs. */
  async function reloadAfterChange(): Promise<void> {
    const before = dialog().preflight;
    act(() => changed?.());
    const reload = dialog().preflight;
    expect(reload).not.toBe(before);
    await act(async () => {
      await reload?.();
    });
    await settle();
  }

  /** Lets the dialog's async content hash land. */
  async function settle(): Promise<void> {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  it('shows the organization share after the change broadcast reloads the share', async () => {
    const props = await open();
    expect(props.existingShare).toBeUndefined();

    await act(async () => {
      await props.share({ scope: 'organization', organizationId: 'org-1' });
    });
    expect(dialog().existingShare?.audience).toBe('organization');

    // The daemon's definitions event lands after the share replied.
    await reloadAfterChange();

    expect(agents.getShared).toHaveBeenLastCalledWith('remote-1');
    expect(dialog().existingShare?.audience).toBe('organization');
    expect(dialog().existingShare?.target?.id).toBe('org-1');
  });

  it('a second change in the same dialog updates that share and creates no other', async () => {
    const props = await open();
    await act(async () => {
      await props.share({ scope: 'organization', organizationId: 'org-1' });
    });
    await reloadAfterChange();

    await act(async () => {
      await dialog().share({ scope: 'team', teamId: 'team-1' });
    });

    expect(agents.createShared).toHaveBeenCalledTimes(1);
    expect(agents.updateShared).toHaveBeenCalledTimes(1);
    expect(agents.updateShared.mock.calls[0]?.[0]).toMatchObject({
      agentId: 'remote-1',
      expectedContentHash: hashOf('remote-1'),
    });
    await reloadAfterChange();
    expect(dialog().existingShare?.audience).toBe('team');
  });

  it('a share recreated after its old one is gone reloads as the new share', async () => {
    // The connected account wrote the old link, so a 404 may recreate it.
    Object.assign(window, {
      api: {
        loadCanopyCloudAccount: (): Promise<{ account: { id: string } }> =>
          Promise.resolve({ account: { id: 'acct-1' } }),
      },
    });
    const props = await open('remote-gone');
    expect(props.existingShare).toBeUndefined();

    await act(async () => {
      await props.share({ scope: 'organization', organizationId: 'org-1' });
    });
    expect(agents.updateShared.mock.calls[0]?.[0]).toMatchObject({
      agentId: 'remote-gone',
      expectedContentHash: hashOf('remote-gone'),
    });
    expect(agents.createShared).toHaveBeenCalledTimes(1);

    await reloadAfterChange();

    expect(agents.getShared).toHaveBeenLastCalledWith('remote-1');
    expect(dialog().existingShare?.audience).toBe('organization');
  });

  describe('right after a share, an unchanged preset has nothing to publish (CAN-10117)', () => {
    // jsdom has no Web Crypto digest; the dialog hashes with it as the app does.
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

    /** The fact once the dialog's async content hash has landed. */
    async function unpublishedOnceHashed(expected: boolean): Promise<void> {
      for (let attempt = 0; attempt < 50; attempt += 1) {
        if (dialog().existingShare?.unpublishedChanges === expected) return;
        await settle();
      }
      expect(dialog().existingShare?.unpublishedChanges).toBe(expected);
    }

    /** Replaces the cloud's copy of the one share, then reloads. */
    async function cloudCopy(
      change: (share: SharedAgentDetail) => SharedAgentDetail,
    ): Promise<void> {
      const share = shares.get('remote-1');
      if (!share) throw new Error('not shared');
      shares.set('remote-1', change(share));
      await reloadAfterChange();
    }

    async function shareToOrganization(): Promise<void> {
      const props = await open(undefined, { realHashes: true });
      await act(async () => {
        await props.share({ scope: 'organization', organizationId: 'org-1' });
      });
      await reloadAfterChange();
      await unpublishedOnceHashed(false);
    }

    it('reports no unpublished changes, so the dialog offers no Publish update', async () => {
      await shareToOrganization();
      expect(agents.getShared).toHaveBeenLastCalledWith('remote-1');
    });

    it('reports a change main stored after the dialog opened', async () => {
      await shareToOrganization();
      // Edited in another window: main broadcasts, the dialog reloads.
      stored = { ...stored, instructions: 'Review the diff twice.' };
      await reloadAfterChange();
      await unpublishedOnceHashed(true);
    });

    it('reports a cloud copy another editor changed', async () => {
      await shareToOrganization();
      await cloudCopy((share) => ({ ...share, contentHash: 'f'.repeat(64) }));
      expect(dialog().existingShare?.unpublishedChanges).toBe(true);
    });

    it('leaves a match unknown when the share ships a package', async () => {
      await shareToOrganization();
      await cloudCopy((share) => ({ ...share, distributionMode: 'package' }));
      expect(dialog().existingShare).toBeDefined();
      expect(dialog().existingShare?.unpublishedChanges).toBeUndefined();
    });

    it('leaves a match unknown when the preset selects something a package would ship', async () => {
      await shareToOrganization();
      // A local collection ships in a package; the hashed document is unchanged.
      stored = {
        ...stored,
        pluginSelections: {
          ...emptyPluginSelections(),
          collectionIds: ['collection-1'],
        },
      };
      await reloadAfterChange();
      expect(dialog().existingShare).toBeDefined();
      expect(dialog().existingShare?.unpublishedChanges).toBeUndefined();
    });

    it('leaves a match unknown while the public link has an older version', async () => {
      await shareToOrganization();
      await cloudCopy((share) => ({
        ...share,
        publicShare: {
          externalId: 'public-1',
          pinnedContentHash: 'e'.repeat(64),
          upToDate: false,
          sharePath: '/s/public-1',
          createdAt: AT,
          updatedAt: AT,
        },
      }));
      expect(dialog().existingShare).toBeDefined();
      expect(dialog().existingShare?.unpublishedChanges).toBeUndefined();
    });
  });
});

it.each(['refused', 'rejected'])(
  'clears organization suggestions when a refresh is %s (CAN-9911)',
  async (failure) => {
    function OpenSuggestions(): JSX.Element {
      const rows = useOpenSkillSuggestions(true);
      return <div>{rows?.map((row) => row.title)}</div>;
    }

    const previous = window.skillSuggestions;
    const list = jest.fn().mockResolvedValueOnce({
      success: true,
      data: [
        {
          id: 's1',
          title: 'Team report',
          owner: { kind: 'organization', organizationId: 'org-1' },
        },
      ],
    });
    const refresh = Promise.withResolvers<{ success: false }>();
    list.mockReturnValueOnce(refresh.promise);
    const onChanged = jest.fn<() => void, [(event: object) => void]>(
      () => (): void => undefined,
    );
    Object.assign(window, { skillSuggestions: { list, onChanged } });
    container = document.createElement('div');
    root = createRoot(container);
    try {
      await act(async () => {
        root.render(<OpenSuggestions />);
        await Promise.resolve();
      });
      expect(container.textContent).toBe('Team report');
      // Leaving the organization invalidates the previously listed rows.
      act(() => onChanged.mock.calls[0][0]({}));
      expect(list).toHaveBeenCalledTimes(2);
      expect(container.textContent).toBe('');
      expect(useSkillSuggestionStore.getState().suggestions).toBeNull();
      await act(async () => {
        if (failure === 'refused') refresh.resolve({ success: false });
        else refresh.reject(new Error('Disconnected'));
        await Promise.resolve();
      });
      expect(container.textContent).toBe('');
      expect(useSkillSuggestionStore.getState().suggestions).toEqual([]);
    } finally {
      Object.assign(window, { skillSuggestions: previous });
    }
  },
);

test('useSkillList settles refreshOrThrow on 3-load chain, workspace switch, and unmount (CAN-9911)', async () => {
  type R = { success: boolean; data?: unknown[]; error?: string };
  const q: Array<PromiseWithResolvers<R>> = [];
  let onChanged: (() => void) | undefined;
  let api!: ReturnType<typeof useSkillList>;
  const Harness = (): null => ((api = useSkillList()), null);
  const [pS, pI] = [window.skills, window.installedItems];
  const ctx = useWorkspaceContextStore;
  const pG = ctx.getState().appliedGeneration;
  mockOrgProjectsEnabled = true;
  const noop = (): void => undefined;
  const skills = {
    loadSkills: (): Promise<R> =>
      q[q.push(Promise.withResolvers<R>()) - 1].promise,
    onChanged: (cb: () => void): (() => void) => ((onChanged = cb), noop),
  };
  Object.assign(window, { skills, installedItems: undefined });
  ctx.setState({ appliedGeneration: 0 });
  root = createRoot((container = document.createElement('div')));
  const ok: R = { success: true, data: [] };
  const step = (fn: () => void): Promise<void> =>
    act(async () => {
      fn();
      await new Promise<void>((r) => {
        setTimeout(r, 0);
      });
    });
  const watch = (): (() => string | null) => {
    let s: string | null = null;
    const onErr = (e: unknown): string =>
      (s = e instanceof Error ? e.message : String(e));
    act(() => void api.refreshOrThrow().then(() => (s = 'ok'), onErr));
    return (): string | null => s;
  };
  try {
    await step(() => root.render(<Harness />));
    await step(() => q[0].resolve(ok));
    const a = watch();
    act(() => void api.refresh());
    await step(() => q[1].resolve(ok));
    expect(a()).toBeNull();
    act(() => onChanged?.());
    await step(() => q[3].resolve({ success: false, error: 'C failed' }));
    expect(a()).toBe('C failed');
    await step(() => q[2].resolve(ok));
    expect(api.error).toBe('C failed');
    const [stale, d] = [api.refresh, watch()];
    await step(() => ctx.setState({ appliedGeneration: 1 }));
    const n = q.length;
    act(() => void stale());
    expect([d(), q.length]).toEqual(['ok', n]);
    await step(() => q[n - 1].resolve(ok));
    const f = watch();
    await step(() => root.unmount());
    expect(f()).toBe('ok');
  } finally {
    mockOrgProjectsEnabled = false;
    ctx.setState({ appliedGeneration: pG });
    Object.assign(window, { skills: pS, installedItems: pI });
  }
});

test('useSkillList settles waiters on onResult throw and sync loadSkills throw (CAN-9911)', async () => {
  type R = { success: boolean; data?: unknown[]; error?: string };
  const q: Array<PromiseWithResolvers<R>> = [];
  let syncThrow: Error | null = null;
  let api!: ReturnType<typeof useSkillList>;
  const Harness = (): null => ((api = useSkillList()), null);
  const [pS, pI] = [window.skills, window.installedItems];
  const skills = {
    loadSkills: (): Promise<R> => {
      if (syncThrow) {
        const err = syncThrow;
        syncThrow = null;
        throw err;
      }
      return q[q.push(Promise.withResolvers<R>()) - 1].promise;
    },
    onChanged: (): (() => void) => (): void => undefined,
  };
  Object.assign(window, { skills, installedItems: undefined });
  root = createRoot((container = document.createElement('div')));
  const step = (fn: () => void): Promise<void> =>
    act(async () => {
      fn();
      await new Promise<void>((r) => {
        setTimeout(r, 0);
      });
    });
  const watch = (): (() => string | null) => {
    let s: string | null = null;
    const onErr = (e: unknown): string =>
      (s = e instanceof Error ? e.message : String(e));
    act(() => void api.refreshOrThrow().then(() => (s = 'ok'), onErr));
    return (): string | null => s;
  };
  try {
    await step(() => root.render(<Harness />));
    await step(() => q[0].resolve({ success: true, data: [] }));
    expect(api.loading).toBe(false);

    // 1. Malformed inventory row makes observeArtifactSkills throw inside onResult.
    const a = watch();
    await step(() => q[1].resolve({ success: true, data: [null] }));
    expect(api.loading).toBe(false);
    expect(api.error).toBeTruthy();
    expect(a()).toBe(api.error);

    // 2. Synchronous throw from window.skills.loadSkills() settles superseded waiters too.
    const b = watch();
    syncThrow = new Error('sync bridge failure');
    await step(() => void api.refresh());
    expect(api.loading).toBe(false);
    expect(api.error).toBe('sync bridge failure');
    expect(b()).toBe('sync bridge failure');
    await step(() => q[2].resolve({ success: true, data: [] }));
    expect(api.error).toBe('sync bridge failure');

    // 3. Direct refreshOrThrow() hitting a synchronous bridge throw settles cleanly.
    syncThrow = new Error('sync direct failure');
    const c = watch();
    await step(() => undefined);
    expect([api.loading, api.error, c()]).toEqual([
      false,
      'sync direct failure',
      'sync direct failure',
    ]);
  } finally {
    Object.assign(window, { skills: pS, installedItems: pI });
  }
});
