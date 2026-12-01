/** @jest-environment jsdom */
/**
 * CAN-8242: every Customize copy says whether its local resource changed
 * since the last share. An edited pipeline, agent, plugin, collection and
 * automation each hand the share panel `unpublishedChanges: true` (it shows
 * "Changes not published" with Publish update) until they're published
 * again, and an unchanged one never does. Each compares the shared version
 * the way the cloud computes it: the pipeline's YAML bytes, the agent
 * document's hash, the plugin's registry entry, the collection's list with
 * its custom skills' SKILL.md hashes, and for automations the hash main
 * keeps when a share lands. A pipeline's label follows only its latest
 * analysis: a failed or superseded one never leaves an older hash behind
 * (CAN-8252).
 *
 * This drives the real share modals; only the panel itself
 * (`DesktopShareResourceDialog`, whose rendering of the fact the CAN-8228
 * panel golden covers), link resolution and the `window` bridges are
 * replaced.
 */
import { act, type ComponentProps, type JSX } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { serializeSharedAgentForHash } from '@canopy/protocol/agents';
import { parsePipelineText } from '@canopy/pipeline-interop/parse-pipeline';
import { automationShareContentKey } from '@canopy/desktop-shared/lib/automation-sharing';
import { emptyPluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import type { ScheduledActivity } from '@canopy/desktop-shared/types';
import type { CollectionConfig } from '@canopy/protocol/collections';
import type { PipelineInfo } from '@canopy/protocol/pipelines';
import type {
  AgentModelDefinition,
  SharedAgentDocument,
} from '@canopy/execution-engine/types/agent-models';
import type { ShareResourceShareInput } from '@canopy/ui-app/sharing';
import type { DesktopShareResourceDialog } from '@/components/shared/share/DesktopShareResourceDialog';
import { SharePipelineModal } from '@/components/pipeline/SharePipelineModal';
import { ShareAgentModal } from '@/components/agents/ShareAgentModal';
import { SharePluginModal } from '@/components/plugins/SharePluginModal';
import { ShareCollectionModal } from '@/components/collections/ShareCollectionModal';
import { ShareAutomationModal } from '@/components/automations/ShareAutomationModal';

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
// The renderer hashes with WebCrypto, as Electron's renderer provides it;
// jsdom has none, so this jsdom test borrows Node's. Node digests on its
// threadpool, which no number of microtask turns waits for on a loaded
// runner, so settle() waits for the digests still in flight.
interface NodeCrypto {
  readonly webcrypto: Crypto;
  readonly createHash: (algorithm: 'sha256') => {
    update: (text: string) => { digest: (encoding: 'hex') => string };
  };
}
const nodeCrypto = jest.requireActual<NodeCrypto>('node:crypto');
const pendingDigests = new Set<Promise<ArrayBuffer>>();
Object.defineProperty(globalThis, 'crypto', {
  value: {
    subtle: {
      digest: (
        algorithm: AlgorithmIdentifier,
        data: BufferSource,
      ): Promise<ArrayBuffer> => {
        const digest = nodeCrypto.webcrypto.subtle.digest(algorithm, data);
        const done = (): void => {
          pendingDigests.delete(digest);
        };
        pendingDigests.add(digest);
        digest.then(done, done);
        return digest;
      },
    },
  },
  configurable: true,
});

type DialogProps = ComponentProps<typeof DesktopShareResourceDialog>;
let mockDialog: DialogProps | null = null;

jest.mock('@/components/shared/share/DesktopShareResourceDialog', () => ({
  DesktopShareResourceDialog: (props: DialogProps): null => {
    mockDialog = props;
    return null;
  },
}));
jest.mock('@/hooks/useCurrentUiStateReporter', () => ({
  useCurrentUiStateReporter: (): void => undefined,
}));
jest.mock('@/hooks/useUnifiedTableData', () => {
  const table = { rows: [], loading: false };
  return { useUnifiedTableData: (): typeof table => table };
});
jest.mock('@/hooks/useCanopyCloudAccountState', () => ({
  useCanopyCloudAccountState: (): { account: null } => ({ account: null }),
}));
jest.mock('@/hooks/useSharedAutomationsWorkflowFormEnabled', () => ({
  useSharedAutomationsWorkflowFormEnabled: (): boolean => false,
}));
jest.mock('@/stores/featureFlagsStore', () => {
  const flags = { isEnabled: (): boolean => false };
  return {
    useFeatureFlagsStore: Object.assign(
      (select: (state: typeof flags) => unknown): unknown => select(flags),
      { getState: (): typeof flags => flags },
    ),
  };
});
jest.mock('@/lib/share-links', () => {
  const resolver = {
    resolveLink: (): Promise<{ url: string; kind: 'scoped' }> =>
      Promise.resolve({ url: 'https://cloud.example/item', kind: 'scoped' }),
    linkFromDetail: (): Promise<null> => Promise.resolve(null),
  };
  const url = (): Promise<string> => Promise.resolve('https://cloud.example');
  return {
    AGENT_PUBLIC_SHARE_CHANGED_EVENT: 'agent-public-share-changed',
    AUTOMATION_PUBLIC_SHARE_CHANGED_EVENT: 'automation-public-share-changed',
    createShareLinkResolver: (): typeof resolver => resolver,
    resolveSharedAgentUrl: url,
    resolveSharedAutomationUrl: url,
    resolveSharedPipelineUrl: url,
    resolveSharedPluginUrl: url,
    resolveSharedSkillUrl: url,
  };
});

const ACCOUNT = 'acct-1';
const NOW = '2026-11-29T00:00:00.000Z';
const TEAM_SHARE: ShareResourceShareInput = {
  scope: 'team',
  teamId: 'team-1',
};
const ANALYSIS = {
  analysisId: 'analysis-1',
  state: 'ready',
  pipelineContentHash: '0'.repeat(64),
  blockers: [],
  expiresAt: '2099-01-01T00:00:00.000Z',
} as const;
const PACKAGED_TEAM_SHARE: ShareResourceShareInput = {
  ...TEAM_SHARE,
  packageSelection: {
    analysisId: 'analysis-1',
    selectedOptionalResourceIds: [],
    analysis: { ...ANALYSIS, blockers: [] },
  },
};

function sha256(text: string): string {
  return nodeCrypto.createHash('sha256').update(text).digest('hex');
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => {
  mockDialog = null;
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

async function settle(): Promise<void> {
  do {
    await act(async () => {
      await Promise.allSettled(pendingDigests);
    });
    for (let i = 0; i < 8; i += 1)
      await act(async () => {
        await Promise.resolve();
      });
  } while (pendingDigests.size > 0);
}

async function render(element: JSX.Element): Promise<void> {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(element);
    await Promise.resolve();
  });
  await settle();
}

async function rerender(element: JSX.Element): Promise<void> {
  await act(async () => {
    root?.render(element);
    await Promise.resolve();
  });
  await settle();
}

function dialog(): DialogProps {
  if (mockDialog === null) throw new Error('The share panel never rendered.');
  return mockDialog;
}

/** Opens the panel: the host loads the resource's current share. */
async function loadShare(): Promise<void> {
  await act(async () => {
    await dialog().preflight?.();
  });
  await settle();
}

/** The panel runs the package review it shows under Includes. */
async function analyze(): Promise<void> {
  await act(async () => {
    await dialog().capabilityPackage?.port?.analyze({});
  });
  await settle();
}

async function publish(input: ShareResourceShareInput): Promise<void> {
  await act(async () => {
    await dialog().share(input);
  });
  await settle();
}

function unpublished(): boolean | undefined {
  return dialog().existingShare?.unpublishedChanges;
}

function scopedDetailFields(): Record<string, unknown> {
  return {
    shareScope: 'team',
    owner: {
      type: 'team',
      id: 'team-1',
      name: 'Design',
      organization: { id: 'org-1', name: 'Acme' },
    },
    createdAt: NOW,
    updatedAt: NOW,
    createdBy: { id: ACCOUNT, name: 'Ada' },
    canUpdate: true,
    canDelete: true,
    publicShare: null,
  };
}

describe('pipelines compare the bytes a share sends with the cloud hash', () => {
  const YAML = [
    'name: Review',
    'on:',
    '  manual: {}',
    'jobs:',
    '  review:',
    '    steps:',
    '      - id: run',
    '        run: echo review',
    '',
  ].join('\n');
  const pipeline = parsePipelineText(YAML);
  const edited = parsePipelineText(
    YAML.replace('echo review', 'echo review twice'),
  );
  const info: PipelineInfo = {
    id: 'pipeline-1',
    name: 'Review',
    filename: 'review.yaml',
    description: '',
    icon: 'workflow',
    source: 'user',
    readonly: false,
    createdAt: NOW,
    updatedAt: NOW,
    remote: {
      accountId: ACCOUNT,
      remoteId: 'remote-pipeline',
      contentHash: 'stored',
      shareScope: 'team',
      sharedAt: NOW,
    },
  };

  function element(document: typeof pipeline): JSX.Element {
    return (
      <SharePipelineModal
        pipeline={document}
        localPipelineInfo={info}
        onClose={jest.fn()}
        onOpenAccountSettings={jest.fn()}
        onShared={jest.fn()}
      />
    );
  }

  function detail(rawPipeline: string): Record<string, unknown> {
    return {
      ...scopedDetailFields(),
      id: 'remote-pipeline',
      name: 'Review',
      rawPipeline,
      // The cloud hashes the bytes it was sent (hashRawPipeline).
      contentHash: sha256(rawPipeline),
    };
  }

  let sharedRaw = '';
  let analysisFails = false;
  // Analyses held until the test releases them, in any order.
  let heldAnalyses: Array<() => void> | null = null;

  beforeEach(() => {
    sharedRaw = '';
    analysisFails = false;
    heldAnalyses = null;
    Object.assign(window, {
      pipelines: {
        getShared: (): Promise<unknown> =>
          Promise.resolve({ success: true, data: detail(sharedRaw) }),
        // Main hashes the YAML it analyzed, the bytes a share then sends.
        analyzePackage: (request: {
          rawPipeline: string;
        }): Promise<unknown> => {
          if (analysisFails) {
            return Promise.resolve({
              success: false,
              error: 'Could not analyze dependencies.',
            });
          }
          const response = {
            success: true,
            data: {
              analysisId: 'analysis-1',
              state: 'ready',
              pipelineContentHash: sha256(request.rawPipeline),
              blockers: [],
              expiresAt: '2099-01-01T00:00:00.000Z',
            },
          };
          const held = heldAnalyses;
          if (held === null) return Promise.resolve(response);
          return new Promise((resolve) => {
            held.push(() => resolve(response));
          });
        },
        createSharedPackaged: (request: {
          rawPipeline: string;
        }): Promise<unknown> => {
          sharedRaw = request.rawPipeline;
          return Promise.resolve({ success: true, data: detail(sharedRaw) });
        },
        cancelPackageAnalysis: (): Promise<void> => Promise.resolve(),
      },
    });
  });

  it('shows Changes not published for an edited pipeline until it is published again', async () => {
    // The cloud has the pipeline as it was first shared.
    await render(element(pipeline));
    await analyze();
    await publish(PACKAGED_TEAM_SHARE);

    await rerender(element(edited));
    await loadShare();
    await analyze();
    expect(unpublished()).toBe(true);

    await publish(PACKAGED_TEAM_SHARE);
    expect(unpublished()).toBeUndefined();
  });

  it('leaves an unchanged pipeline without the label', async () => {
    await render(element(pipeline));
    await analyze();
    await publish(PACKAGED_TEAM_SHARE);
    await loadShare();
    await analyze();
    expect(unpublished()).toBeUndefined();
  });

  /**
   * Starts the panel's analysis without waiting for it. The outcome is
   * wrapped so the caller decides when to wait on it.
   */
  async function startAnalysis(): Promise<{
    readonly outcome: Promise<unknown>;
  }> {
    let outcome: Promise<unknown> = Promise.resolve();
    await act(async () => {
      const started = dialog().capabilityPackage?.port?.analyze({});
      outcome = Promise.resolve(started).then(
        () => 'resolved',
        (error: unknown) => error,
      );
      await Promise.resolve();
    });
    return { outcome };
  }

  it('drops the hash of an earlier analysis when the next one fails', async () => {
    await render(element(pipeline));
    await analyze();
    await publish(PACKAGED_TEAM_SHARE);
    await rerender(element(edited));
    await loadShare();
    await analyze();
    expect(unpublished()).toBe(true);

    // The author undoes the edit, and its analysis fails: the edit's hash no
    // longer describes the pipeline, so the label is unknown.
    analysisFails = true;
    await rerender(element(pipeline));
    const failed = await startAnalysis();
    await act(async () => {
      await expect(failed.outcome).resolves.toThrow(
        'Could not analyze dependencies.',
      );
    });
    await settle();
    expect(unpublished()).toBeUndefined();
  });

  it('keeps the newest analysis when an older one resolves after it', async () => {
    await render(element(pipeline));
    await analyze();
    await publish(PACKAGED_TEAM_SHARE);
    await rerender(element(edited));
    await loadShare();

    // An analysis of the edit is still in flight when the author undoes it
    // and the panel analyzes again.
    const held: Array<() => void> = [];
    heldAnalyses = held;
    const older = await startAnalysis();
    await rerender(element(pipeline));
    const newer = await startAnalysis();
    expect(held).toHaveLength(2);

    await act(async () => {
      held[1]?.();
      await newer.outcome;
    });
    await settle();
    expect(unpublished()).toBeUndefined();

    await act(async () => {
      held[0]?.();
      await older.outcome;
    });
    await settle();
    expect(unpublished()).toBeUndefined();
  });
});

describe('agents hash the document a share sends the way the cloud does', () => {
  const base: AgentModelDefinition = {
    id: 'agent_model_reviewer',
    name: 'Reviewer',
    baseModel: 'sonnet',
    instructions: 'Review the change.',
    pluginSelections: emptyPluginSelections(),
    createdAt: NOW,
    updatedAt: NOW,
    remoteId: 'remote-agent',
    remoteAccountId: ACCOUNT,
  };

  function sharedDocument(agent: AgentModelDefinition): SharedAgentDocument {
    return {
      version: 1,
      id: agent.id,
      name: agent.name,
      baseModel: agent.baseModel,
      instructions: agent.instructions,
      plugins: [],
    };
  }

  function detail(document: SharedAgentDocument): Record<string, unknown> {
    return {
      ...scopedDetailFields(),
      id: 'remote-agent',
      name: document.name,
      modelId: document.id,
      baseModel: document.baseModel,
      instructionsPreview: document.instructions,
      // The cloud hashes the document it stores (hashSharedAgent).
      contentHash: sha256(serializeSharedAgentForHash(document)),
      agent: document,
    };
  }

  let shared = sharedDocument(base);

  beforeEach(() => {
    shared = sharedDocument(base);
    Object.assign(window, {
      agents: {
        getShared: (): Promise<unknown> => Promise.resolve(detail(shared)),
        onChanged: (): (() => void) => (): void => undefined,
        analyzeCapabilityPackage: (): Promise<never> =>
          Promise.reject(new Error('not analyzed here')),
        updateShared: (request: {
          agent: SharedAgentDocument;
        }): Promise<unknown> => {
          shared = request.agent;
          return Promise.resolve({ ok: true, value: detail(shared) });
        },
      },
    });
  });

  function element(agent: AgentModelDefinition): JSX.Element {
    return (
      <ShareAgentModal
        agent={agent}
        onClose={jest.fn()}
        onOpenAccountSettings={jest.fn()}
        onShared={jest.fn()}
      />
    );
  }

  it('shows Changes not published for edited instructions until they are published again', async () => {
    await render(
      element({ ...base, instructions: 'Review the change, then test it.' }),
    );
    await loadShare();
    expect(unpublished()).toBe(true);

    await publish({ ...TEAM_SHARE, packageSelection: null });
    expect(unpublished()).toBeUndefined();
  });

  it('leaves an unchanged agent without the label', async () => {
    await render(element(base));
    await loadShare();
    expect(unpublished()).toBeUndefined();
  });
});

describe("plugins compare the registry entry, the plugin's whole shared version", () => {
  const ref = {
    type: 'claude_plugin',
    marketplace: { type: 'github', repo: 'acme/plugins' },
    plugin_name: 'lint',
  } as const;
  const REF_KEY = 'claude_plugin:github:acme/plugins:lint';

  let sharedDescription: string | null = 'Lints code.';
  let publicShare: Record<string, unknown> | null = null;

  function detail(): Record<string, unknown> {
    return {
      ...scopedDetailFields(),
      publicShare,
      externalId: 'remote-plugin',
      refKey: REF_KEY,
      ref,
      name: 'Lint',
      description: sharedDescription,
      marketplaceOrigin: 'github:acme/plugins',
    };
  }

  beforeEach(() => {
    sharedDescription = 'Lints code.';
    publicShare = null;
    Object.assign(window, {
      api: {
        loadCanopyCloudAccount: (): Promise<unknown> =>
          Promise.resolve({ account: { id: ACCOUNT } }),
      },
      plugins: {
        listShared: (): Promise<unknown> =>
          Promise.resolve({ success: true, data: { data: [detail()] } }),
        getShared: (): Promise<unknown> =>
          Promise.resolve({ success: true, data: detail() }),
        updateShared: (request: {
          description: string | null;
        }): Promise<unknown> => {
          sharedDescription = request.description;
          return Promise.resolve({ success: true, data: detail() });
        },
      },
    });
  });

  function element(description: string): JSX.Element {
    return (
      <SharePluginModal
        pluginRef={ref}
        name="Lint"
        description={description}
        onClose={jest.fn()}
      />
    );
  }

  it('shows Changes not published for an edited description until it is published again', async () => {
    await render(element('Lints and formats code.'));
    await loadShare();
    expect(unpublished()).toBe(true);

    await publish(TEAM_SHARE);
    await loadShare();
    expect(unpublished()).toBe(false);
  });

  it('says nothing is left to publish for an unchanged plugin', async () => {
    await render(element('Lints code.'));
    await loadShare();
    expect(unpublished()).toBe(false);
  });

  it('keeps Publish update offered while the public link pins an older entry', async () => {
    // The entry matches, but the public link still serves an older one, so
    // the panel's stale-link state decides and Publish update stays.
    publicShare = {
      externalId: 'public-plugin',
      pinnedRefKey: REF_KEY,
      upToDate: false,
      sharePath: '/portal/plugins/plugins/shared/public-plugin',
      createdAt: NOW,
      updatedAt: NOW,
    };
    await render(element('Lints code.'));
    await loadShare();
    expect(unpublished()).toBeUndefined();
    expect(dialog().existingShare?.publicLinkStale).toBe(true);
  });
});

describe("collections compare their list and custom skills' SKILL.md", () => {
  const SKILL_V1 = '---\nname: triage\n---\n# Triage\nSort issues.\n';
  const SKILL_V2 = '---\nname: triage\n---\n# Triage\nSort and label.\n';
  const collection: CollectionConfig = {
    id: 'collection-1',
    name: 'Support',
    description: 'Support tools',
    skills: [{ sourceId: 'custom:app', skillName: 'triage' }],
    plugins: [],
    mcpServers: [],
    updatedAt: NOW,
    remote: {
      accountId: ACCOUNT,
      remoteId: 'remote-collection',
      contentHash: 'stored',
      shareScope: 'team',
      sharedAt: NOW,
    },
  };

  let localSkill = SKILL_V1;
  let sharedSkillHash = sha256(SKILL_V1);

  function detail(): Record<string, unknown> {
    const document = {
      version: 1,
      name: 'Support',
      description: 'Support tools',
      items: [
        {
          type: 'custom_skill',
          // The cloud stores a draft skill under its own id.
          skillId: 'cloud-skill-1',
          skill_name: 'triage',
          contentHash: sharedSkillHash,
        },
      ],
    };
    const rawCollection = JSON.stringify(document, null, 2);
    return {
      ...scopedDetailFields(),
      id: 'remote-collection',
      name: 'Support',
      description: 'Support tools',
      contentHash: sha256(rawCollection),
      itemCounts: { skills: 0, plugins: 0, customSkills: 1 },
      rawCollection,
      collection: document,
      customSkills: [],
    };
  }

  beforeEach(() => {
    localSkill = SKILL_V1;
    sharedSkillHash = sha256(SKILL_V1);
    Object.assign(window, {
      skills: {
        loadSkills: (): Promise<unknown> =>
          Promise.resolve({
            success: true,
            data: [{ sourceId: 'custom:app', name: 'triage', custom: true }],
          }),
        readRawSkill: (): Promise<string> => Promise.resolve(localSkill),
      },
      plugins: {
        loadMarketplaces: (): Promise<unknown> =>
          Promise.resolve({ success: true, data: { marketplaces: [] } }),
      },
      collections: {
        getShared: (): Promise<unknown> => Promise.resolve(detail()),
        analyzeCapabilityPackage: (): Promise<unknown> =>
          Promise.resolve({
            analysisId: 'analysis-1',
            state: 'ready',
            pipelineContentHash: 'unused',
            blockers: [],
            expiresAt: '2099-01-01T00:00:00.000Z',
          }),
        cancelCapabilityPackageAnalysis: (): Promise<void> => Promise.resolve(),
        updateShared: (request: {
          customSkills?: { rawSkill: string }[];
        }): Promise<unknown> => {
          sharedSkillHash = sha256(request.customSkills?.[0]?.rawSkill ?? '');
          return Promise.resolve({ ok: true, value: detail() });
        },
      },
    });
  });

  function element(): JSX.Element {
    return (
      <ShareCollectionModal
        collection={collection}
        onClose={jest.fn()}
        onOpenAccountSettings={jest.fn()}
        onShared={jest.fn()}
      />
    );
  }

  it('shows Changes not published for an edited custom skill until it is published again', async () => {
    localSkill = SKILL_V2;
    await render(element());
    await loadShare();
    await analyze();
    expect(unpublished()).toBe(true);

    await publish({ ...TEAM_SHARE, packageSelection: null });
    expect(unpublished()).toBeUndefined();
  });

  it('leaves an unchanged collection without the label', async () => {
    await render(element());
    await loadShare();
    await analyze();
    expect(unpublished()).toBeUndefined();
  });
});

describe('automations compare with the hash main kept when the share landed', () => {
  const published: ScheduledActivity = {
    version: 1,
    id: 'automation-1',
    name: 'Morning review',
    enabled: true,
    schedule: { kind: 'cron', expression: '0 9 * * *', timezone: 'local' },
    action: { type: 'app_advisor_prompt', prompt: 'Review the changes' },
    createdAt: NOW,
    updatedAt: NOW,
    failureCount: 0,
  };
  const SHARED_HASH = 'cloud-automation-hash';

  /** The listed automation with the link main wrote when `recordedFrom` was shared. */
  function withRemote(
    activity: ScheduledActivity,
    recordedFrom: ScheduledActivity,
    contentHash = SHARED_HASH,
  ): ScheduledActivity {
    return {
      ...activity,
      remote: {
        accountId: ACCOUNT,
        remoteId: 'remote-automation',
        contentHash,
        localContentHash: sha256(automationShareContentKey(recordedFrom)),
        shareScope: 'team',
        sharedAt: NOW,
      },
    };
  }

  let sharedContentHash = SHARED_HASH;

  beforeEach(() => {
    sharedContentHash = SHARED_HASH;
    Object.assign(window, {
      api: {
        automations: {
          getShared: (): Promise<unknown> =>
            Promise.resolve({
              ...scopedDetailFields(),
              id: 'remote-automation',
              name: 'Morning review',
              contentHash: sharedContentHash,
              automation: { description: '' },
            }),
        },
      },
    });
  });

  function element(activity: ScheduledActivity): JSX.Element {
    return (
      <ShareAutomationModal
        activity={activity}
        onClose={jest.fn()}
        onOpenAccountSettings={jest.fn()}
        onShared={jest.fn()}
      />
    );
  }

  it('shows Changes not published for an edited prompt until it is published again', async () => {
    const edited: ScheduledActivity = {
      ...published,
      action: { type: 'app_advisor_prompt', prompt: 'Review and test' },
    };
    await render(element(withRemote(edited, published)));
    await loadShare();
    expect(unpublished()).toBe(true);

    // Publishing writes the edited automation's hash with the new link.
    sharedContentHash = 'cloud-automation-hash-2';
    await rerender(element(withRemote(edited, edited, sharedContentHash)));
    await loadShare();
    expect(unpublished()).toBeUndefined();
  });

  it('leaves an unchanged automation, or one another editor republished, without the label', async () => {
    await render(element(withRemote(published, published)));
    await loadShare();
    expect(unpublished()).toBeUndefined();

    // Another editor's update: the recorded hash no longer describes it.
    sharedContentHash = 'someone-elses-update';
    const edited: ScheduledActivity = { ...published, name: 'Evening review' };
    await rerender(element(withRemote(edited, published)));
    await loadShare();
    expect(unpublished()).toBeUndefined();
  });
});
