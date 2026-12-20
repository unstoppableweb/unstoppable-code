import { isDeepStrictEqual } from 'node:util';
import { MAX_ARCHIVE_RETENTION_DAYS } from '@canopy/protocol/archive-retention';
import type { ChatTabPluginSelections } from '@canopy/protocol/plugins/selections';
import {
  isProjectStartPage,
  type ProjectStartPage,
} from '@canopy/protocol/start-page';
import {
  validateWorkspaceTemplateStarterPrompts,
  type WorkspaceTemplateStarterPrompt,
} from '@canopy/protocol/workspace-templates';
import type {
  CoworkWorkspaceSettings,
  StandaloneProjectPreset,
} from '../../workspace/workspace-config-types';
import {
  w5ExpectedRevision,
  type W5BoundaryOptions,
} from '../boundary-operation';
import type { W5Resource } from '../commit-log/commit-log';
import { createW5CompositionLocks } from '../composition-operation';
import { createW5SingleDecisionOperation } from '../single-decision-operation';
import type { W5StorageTarget } from '../storage-target';
import {
  hasLegacyAccountMcpRef,
  loadAccountMcpRefMapper,
  withMappedAccountMcpRefs,
  type W5AccountMcpRefs,
  type W5WorkspaceCommandHost,
  type W5WorkspaceManifestEditor,
} from './ports';

/**
 * The preset a Chat project's settings save gives its default plugins: the
 * default preset after the save, only when its plugins differ from the
 * stored default preset's (CAN-7661). Undefined leaves the defaults as they
 * are, so saving other settings keeps defaults set by hand or by "All
 * projects". Every writer of Cowork settings decides with this.
 */
export function changedDefaultPreset(
  stored: Pick<CoworkWorkspaceSettings, 'defaultPresetId' | 'presets'>,
  next: Pick<CoworkWorkspaceSettings, 'defaultPresetId' | 'presets'>,
  normalize: (selections: ChatTabPluginSelections) => ChatTabPluginSelections,
): StandaloneProjectPreset | undefined {
  const find = (
    settings: Pick<CoworkWorkspaceSettings, 'defaultPresetId' | 'presets'>,
  ): StandaloneProjectPreset | undefined =>
    settings.presets?.find(({ id }) => id === settings.defaultPresetId);
  const preset = find(next);
  if (preset?.pluginSelections === undefined) return undefined;
  const before = find(stored)?.pluginSelections;
  return before !== undefined &&
    isDeepStrictEqual(normalize(before), normalize(preset.pluginSelections))
    ? undefined
    : preset;
}

/*
 * The daemon's decision of `core.workspace.cowork.update` (CAN-4719, A28′(a);
 * CAN-9912): Cowork settings and their preset-derived `defaultPluginSelections`,
 * over the daemon's own W5 binding. Electron main's boundary
 * (`cowork-workspace-crud.ts` / `cowork-workspace-records.ts`) decides the same
 * manifest fields; this runs the decision in the daemon so main sends the
 * operation and the daemon reads, decides and commits `workspace.json`.
 *
 * With `workEntryBaseline` (revision 3, CAN-10387) the daemon also stamps the
 * Work Entry Auto Delete baseline on `work-entries.json` before deciding.
 * With `accountMcpRefs` (revision 4, CAN-10590) it resolves legacy account
 * refs in the incoming presets from the caller's account list, under the
 * reservation, so main no longer canonicalizes them. Legacy-chat
 * plugin-defaults normalization still runs in Electron main before the send:
 * no daemon operation writes those chats yet (CAN-7085).
 */

const COWORK_FIELDS: ReadonlySet<string> = new Set([
  'createdAt',
  'description',
  'defaultModel',
  'defaultPresetId',
  'presets',
  'archiveRetentionDays',
  'autoArchiveDays',
  'starterPrompts',
  'startPage',
]);

const INDEX_UNAVAILABLE_MESSAGE =
  "Couldn't update this project because the project list couldn't be read. Try again.";
const COWORK_NOT_FOUND_MESSAGE = 'Chat project not found';

export type W5CoworkSettingsRefusal =
  | 'invalid-request'
  | 'not-found'
  | 'index-unavailable'
  | 'configuration-unavailable'
  | 'activity-unavailable';

/** A refusal before anything was written. */
export class W5CoworkSettingsRefusedError extends Error {
  constructor(
    readonly reason: W5CoworkSettingsRefusal,
    message: string,
  ) {
    super(message);
    this.name = 'W5CoworkSettingsRefusedError';
  }
}

function refuse(reason: W5CoworkSettingsRefusal, message: string): never {
  throw new W5CoworkSettingsRefusedError(reason, message);
}

export interface W5CoworkSettingsPatch {
  description?: string;
  defaultModel?: string;
  defaultPresetId?: string;
  presets?: StandaloneProjectPreset[];
  archiveRetentionDays?: number | null;
  autoArchiveDays?: number | null;
  starterPrompts?: WorkspaceTemplateStarterPrompt[];
  startPage?: ProjectStartPage | null;
}

export interface W5CoworkSettingsUpdateRequest extends W5BoundaryOptions {
  workspaceId: string;
  settings: W5CoworkSettingsPatch;
  /**
   * The account main is signed in as (CAN-10590): legacy account refs in the
   * incoming presets are resolved from its list. Absent, none are.
   */
  expectedCloudAccountId?: string;
}

export interface W5CoworkSettingsUpdateOutcome {
  workspaceId: string;
}

export interface W5CoworkSettingsIndexReader {
  read(): Promise<{
    readonly authority: 'ok' | 'absent' | 'partial' | 'unreadable';
    readonly entries: ReadonlyArray<{
      readonly id: string;
      readonly type?: string;
    }>;
  }>;
}

/** The Work Entry stamp a save that turns Auto Delete on makes first. */
export interface W5CoworkWorkEntryBaseline {
  /** The stored manifest, read without a lock. */
  readManifest(
    workspaceId: string,
  ): Promise<{ authority: string; document?: Record<string, unknown> }>;
  /** Stamps every Work Entry's `lastTouchedAt`, under the registry lock. */
  touchAll(workspaceId: string, touchedAt: string): Promise<void>;
}

export interface W5CoworkSettingsCommandHost extends W5WorkspaceCommandHost<'chat_project_update'> {
  index: W5CoworkSettingsIndexReader;
  manifest: W5WorkspaceManifestEditor;
  storage: { manifest: W5StorageTarget };
  /**
   * Normalizes a selected preset's plugin selections using the desktop read's
   * normalizer; absent when the daemon was constructed without one, in which
   * case a preset-derived plugin default write is refused as unavailable.
   */
  normalizePluginSelections: (
    selections: ChatTabPluginSelections,
  ) => ChatTabPluginSelections;
  /** Absent, nothing is stamped: the client stamps before sending. */
  workEntryBaseline?: W5CoworkWorkEntryBaseline;
  /** Absent, incoming presets keep their legacy account refs (CAN-10590). */
  accountMcpRefs?: W5AccountMcpRefs;
}

export interface W5CoworkSettingsCommands {
  updateCoworkSettings(
    request: W5CoworkSettingsUpdateRequest,
  ): Promise<W5CoworkSettingsUpdateOutcome>;
}

function isDayCount(value: unknown, minimum: number): boolean {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= minimum &&
    value <= MAX_ARCHIVE_RETENTION_DAYS
  );
}

/** Main's `admitSettings` rules for the A28′(a) Cowork settings fields. */
function admitCoworkSettingsPatch(
  patch: W5CoworkSettingsPatch,
): W5CoworkSettingsPatch {
  if (patch.starterPrompts !== undefined) {
    const parsed = validateWorkspaceTemplateStarterPrompts(
      patch.starterPrompts,
    );
    if (!parsed.ok) refuse('invalid-request', parsed.error);
  }
  if (
    patch.startPage !== undefined &&
    patch.startPage !== null &&
    !isProjectStartPage(patch.startPage)
  ) {
    refuse('invalid-request', 'Invalid start page');
  }
  if (
    patch.archiveRetentionDays !== undefined &&
    patch.archiveRetentionDays !== null &&
    !isDayCount(patch.archiveRetentionDays, 0)
  ) {
    refuse(
      'invalid-request',
      `Archive retention must be null or an integer from 0 to ${MAX_ARCHIVE_RETENTION_DAYS}`,
    );
  }
  if (
    patch.autoArchiveDays !== undefined &&
    patch.autoArchiveDays !== null &&
    !isDayCount(patch.autoArchiveDays, 1)
  ) {
    refuse(
      'invalid-request',
      `Auto Delete inactivity must be null or an integer from 1 to ${MAX_ARCHIVE_RETENTION_DAYS}`,
    );
  }
  return {
    ...(patch.description !== undefined && { description: patch.description }),
    ...(patch.defaultModel !== undefined && {
      defaultModel: patch.defaultModel,
    }),
    ...(patch.defaultPresetId !== undefined && {
      defaultPresetId: patch.defaultPresetId,
    }),
    ...(patch.presets !== undefined && { presets: patch.presets }),
    ...(patch.archiveRetentionDays !== undefined && {
      archiveRetentionDays: patch.archiveRetentionDays,
    }),
    ...(patch.autoArchiveDays !== undefined && {
      autoArchiveDays: patch.autoArchiveDays,
    }),
    ...(patch.starterPrompts !== undefined && {
      starterPrompts: patch.starterPrompts,
    }),
    ...(patch.startPage !== undefined && { startPage: patch.startPage }),
  };
}

/** Keeps unknown nested Cowork fields while dropping malformed known ones. */
function preserveUnknownCoworkFields(
  rawCowork: Readonly<Record<string, unknown>> | undefined,
  normalized: CoworkWorkspaceSettings | undefined,
): Record<string, unknown> & CoworkWorkspaceSettings {
  const unknown = rawCowork
    ? Object.fromEntries(
        Object.entries(rawCowork).filter(([key]) => !COWORK_FIELDS.has(key)),
      )
    : {};
  return { ...unknown, ...normalized };
}

function decodeCoworkSettingsOutcome(
  value: unknown,
): W5CoworkSettingsUpdateOutcome {
  if (
    typeof value !== 'object' ||
    value === null ||
    !('workspaceId' in value) ||
    typeof value.workspaceId !== 'string'
  ) {
    throw new Error('The saved Cowork settings outcome is malformed.');
  }
  return { workspaceId: value.workspaceId };
}

function isRefusal(error: unknown): boolean {
  return error instanceof W5CoworkSettingsRefusedError;
}

/** Main's `resolveAutoArchiveDays`: on for an in-range whole day count. */
function autoDeleteOn(autoArchiveDays: unknown): boolean {
  return isDayCount(autoArchiveDays, 1);
}

/**
 * Stamps every Work Entry when the patch turns Auto Delete on against the
 * stored manifest, as main's `prepareCoworkSettingsDaemonSave` did. A manifest
 * that isn't a readable Cowork one stamps nothing: the decision refuses it.
 */
async function stampAutoDeleteBaseline(
  baseline: W5CoworkWorkEntryBaseline,
  workspaceId: string,
  settings: W5CoworkSettingsPatch,
): Promise<void> {
  if (!autoDeleteOn(settings.autoArchiveDays)) return;
  const read = await baseline.readManifest(workspaceId);
  const document = read.document;
  if (read.authority !== 'ok' || document?.type !== 'cowork') return;
  const stored = document.cowork;
  if (
    typeof stored === 'object' &&
    stored !== null &&
    'autoArchiveDays' in stored &&
    autoDeleteOn(stored.autoArchiveDays)
  )
    return;
  try {
    await baseline.touchAll(workspaceId, new Date().toISOString());
  } catch (error) {
    refuse(
      'activity-unavailable',
      error instanceof Error ? error.message : String(error),
    );
  }
}

/** `core.workspace.cowork.update` over `host`, for one wire call's principal. */
export function createW5CoworkSettingsCommands(
  host: W5CoworkSettingsCommandHost,
): W5CoworkSettingsCommands {
  const run = createW5SingleDecisionOperation<'chat_project_update'>(
    host.decision,
    isRefusal,
  );
  const locks = createW5CompositionLocks(host.paths);

  async function updateCoworkSettings(
    request: W5CoworkSettingsUpdateRequest,
  ): Promise<W5CoworkSettingsUpdateOutcome> {
    const { workspaceId, expectedRevision } = request;
    host.validateId(workspaceId, 'projectId');
    const settings = admitCoworkSettingsPatch(request.settings);
    const resource: W5Resource = { kind: 'workspace', workspaceId };
    const outcome: W5CoworkSettingsUpdateOutcome = { workspaceId };
    const baseline = host.workEntryBaseline;
    const accountMcpRefs = host.accountMcpRefs;
    // The presets the decision writes: the admitted ones, with legacy
    // account refs resolved when the caller named its account. The keyed
    // parameters stay as admitted, so a same-key retry replays.
    let presets = settings.presets;
    const mapPresets = async (): Promise<void> => {
      const incoming = settings.presets;
      const mapper = await loadAccountMcpRefMapper(
        accountMcpRefs,
        request.expectedCloudAccountId,
        incoming?.some(({ pluginSelections }) =>
          hasLegacyAccountMcpRef(pluginSelections),
        ) === true,
      );
      presets = incoming?.map((preset) => {
        const pluginSelections = withMappedAccountMcpRefs(
          preset.pluginSelections,
          mapper,
        );
        return pluginSelections === preset.pluginSelections
          ? preset
          : { ...preset, pluginSelections };
      });
    };
    return run(
      {
        operation: 'core.workspace.cowork.update',
        source: 'chat_project_update',
        idempotencyKey: request.idempotencyKey,
        parameters: () => ({ workspaceId, settings }),
        storage: [host.storage.manifest],
        // Under the reservation, outside the commit's locks (the registry
        // lock may wait 30 s, the account list 1 s); a replay never stamps
        // or reads the list. A refused decision can still leave fresher
        // recency, as main's stamp did.
        ...((baseline || accountMcpRefs) && {
          reservedAdmit: async (): Promise<void> => {
            if (baseline)
              await stampAutoDeleteBaseline(baseline, workspaceId, settings);
            await mapPresets();
          },
        }),
      },
      () => Promise.resolve(),
      decodeCoworkSettingsOutcome,
      (_admitted, options, save) =>
        host.withCommit(
          {
            ...options,
            locks: locks({ index: true, manifests: [workspaceId] }),
            expectedRevisions: w5ExpectedRevision(resource, expectedRevision),
          },
          async () => {
            await host.checkExpectedRevision(resource, expectedRevision);
            const indexRead = await host.index.read();
            if (
              indexRead.authority !== 'ok' &&
              indexRead.authority !== 'absent'
            )
              refuse('index-unavailable', INDEX_UNAVAILABLE_MESSAGE);
            const entry = indexRead.entries.find(
              (candidate) =>
                candidate.id === workspaceId && candidate.type === 'cowork',
            );
            if (!entry) refuse('not-found', COWORK_NOT_FOUND_MESSAGE);
            const edited = await host.manifest.edit(
              workspaceId,
              (view, read) => {
                if (read.authority === 'absent' || view.type !== 'cowork')
                  refuse('not-found', COWORK_NOT_FOUND_MESSAGE);
                const next = preserveUnknownCoworkFields(
                  view.rawCowork,
                  view.cowork,
                );
                if (settings.description !== undefined)
                  next.description = settings.description;
                if (settings.defaultModel !== undefined)
                  next.defaultModel = settings.defaultModel;
                if (settings.defaultPresetId !== undefined)
                  next.defaultPresetId = settings.defaultPresetId;
                if (presets !== undefined) next.presets = presets;
                if (settings.archiveRetentionDays !== undefined)
                  next.archiveRetentionDays = settings.archiveRetentionDays;
                if (settings.autoArchiveDays !== undefined)
                  next.autoArchiveDays = settings.autoArchiveDays;
                if (settings.starterPrompts !== undefined)
                  next.starterPrompts = settings.starterPrompts;
                if (settings.startPage === null) delete next.startPage;
                else if (settings.startPage !== undefined)
                  next.startPage = settings.startPage;

                const preset = changedDefaultPreset(
                  view.cowork ?? {},
                  next,
                  (s) => host.normalizePluginSelections(s),
                );
                const derivedDefaults =
                  preset === undefined
                    ? undefined
                    : host.normalizePluginSelections(preset.pluginSelections);
                return {
                  result: outcome,
                  change: {
                    cowork: next,
                    ...(derivedDefaults !== undefined && {
                      defaultPluginSelections: derivedDefaults,
                    }),
                  },
                };
              },
            );
            if (edited.status === 'unreadable')
              refuse('configuration-unavailable', edited.message);
            return save(edited.result);
          },
        ),
    );
  }

  return { updateCoworkSettings };
}
