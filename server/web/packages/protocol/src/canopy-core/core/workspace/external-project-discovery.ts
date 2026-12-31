import { z } from 'zod';
import { CanopyQueryRequestMetadataSchema } from '../../common';
import {
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import { inherentOperationErrorSchema } from '../shared';

export const CORE_WORKSPACE_EXTERNAL_PROJECT_DISCOVERY_GRANTS = {
  host: 'core.workspace.externalProjectDiscovery.host',
} as const;

export const CORE_WORKSPACE_EXTERNAL_PROJECT_DISCOVERY_MAX_CUSTOM_ROOTS = 50;

export const CORE_WORKSPACE_EXTERNAL_PROJECT_DISCOVERY_FAILED_CODE =
  'core.workspace.externalProjectDiscovery.failed';

export const CORE_WORKSPACE_EXTERNAL_PROJECT_PROVIDERS = [
  'claude',
  'codex',
  't3code',
  'opencode',
] as const;

const Provider = z.enum(CORE_WORKSPACE_EXTERNAL_PROJECT_PROVIDERS);
const NativeProvider = z.enum(['claude', 'codex', 'opencode']);
const Surface = z.enum([
  'claude-code',
  'claude-desktop',
  'codex-cli',
  'codex-desktop',
  't3-code',
  'opencode',
  'custom-folder',
  'nested-repository',
]);
const Time = z.string().nullable();
const Size = z.number().min(0);
const Count = z.int().min(0);

const SessionSummary = z.strictObject({
  id: z.string(),
  provider: Provider,
  title: z.string().nullable(),
  startedAt: Time,
  lastActivityAt: Time,
  continuable: z.boolean(),
  importedChatId: z.string().optional(),
  sizeBytes: Size,
  backingProvider: NativeProvider.optional(),
  archived: z.boolean().optional(),
  tier: z.enum(['native', 'history']).optional(),
});

const Candidate = z.strictObject({
  id: z.string().min(1),
  providers: z.array(Provider),
  surfaces: z.array(Surface),
  displayName: z.string(),
  rootPath: z.string().min(1),
  kind: z.enum(['git', 'folder']),
  headUnborn: z.boolean().optional(),
  status: z.enum([
    'available',
    'already-tracked',
    'already-imported',
    'unavailable',
  ]),
  statusReason: z.string().optional(),
  trackedWorkspaceId: z.string().optional(),
  linkedWorktreePaths: z.array(z.string()),
  lastActivityAt: Time,
  sessions: z.array(SessionSummary),
  sessionCount: Count,
  importableSessionCount: Count,
  nestedRepositories: z
    .strictObject({ count: Count, complete: z.boolean() })
    .optional(),
  parentCandidateIds: z.array(z.string()).optional(),
});

const Session = z.strictObject({
  id: z.string(),
  provider: Provider,
  surface: Surface,
  kind: z.enum([
    'claude-jsonl',
    'codex-rollout',
    't3-thread',
    'opencode-session',
  ]),
  cwd: z.string(),
  sourcePath: z.string().min(1),
  title: z.string().nullable(),
  startedAt: Time,
  lastActivityAt: Time,
  sizeBytes: Size,
  native: z.boolean(),
  backing: z
    .strictObject({
      provider: NativeProvider,
      kind: z.enum(['claude-jsonl', 'codex-rollout', 'opencode-session']),
      sourcePath: z.string().min(1),
      id: z.string(),
      sizeBytes: Size,
    })
    .optional(),
  archived: z.boolean().optional(),
  storeId: z.string().optional(),
  aliasIds: z.array(z.string()).optional(),
  driver: z.string().optional(),
});

const HistoryChat = z.strictObject({
  id: z.string(),
  cwd: z.string(),
  title: z.string().min(1),
  lastActivityAt: Time,
});

const Params = z.strictObject({
  providers: z
    .array(Provider)
    .max(CORE_WORKSPACE_EXTERNAL_PROJECT_PROVIDERS.length)
    .optional(),
  customRoots: z
    .array(z.string().min(1))
    .max(CORE_WORKSPACE_EXTERNAL_PROJECT_DISCOVERY_MAX_CUSTOM_ROOTS)
    .optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

const Result = z.strictObject({
  scannedAt: z.string().min(1),
  candidates: z.array(Candidate),
  sessions: z.array(
    z.strictObject({
      candidateId: z.string().min(1),
      sessions: z.array(Session),
    }),
  ),
  history: z.array(HistoryChat).nullable(),
  diagnostics: z.array(
    z.strictObject({ source: z.string(), message: z.string() }),
  ),
  providersDetected: z.strictObject({
    claude: z.boolean(),
    codex: z.boolean(),
    t3code: z.boolean(),
    opencode: z.boolean(),
  }),
  customRootCandidates: z.array(
    z.strictObject({ root: z.string(), candidateId: z.string().min(1) }),
  ),
});

export type CoreWorkspaceExternalProjectProvider = z.output<typeof Provider>;
export type CoreWorkspaceExternalProjectSurface = z.output<typeof Surface>;
export type CoreWorkspaceExternalProjectCandidate = z.output<typeof Candidate>;
export type CoreWorkspaceExternalProjectSessionSummary = z.output<
  typeof SessionSummary
>;
export type CoreWorkspaceExternalProjectSession = z.output<typeof Session>;
export type CoreWorkspaceExternalProjectHistoryChat = z.output<
  typeof HistoryChat
>;
export type CoreWorkspaceExternalProjectDiscoveryScanParams = z.output<
  typeof Params
>;
export type CoreWorkspaceExternalProjectDiscoveryScanResult = z.output<
  typeof Result
>;

export const CORE_WORKSPACE_EXTERNAL_PROJECT_DISCOVERY_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.workspace.externalProjectDiscovery.scan': defineCanopyQuery({
      plane: 'core',
      domain: 'workspace',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_WORKSPACE_EXTERNAL_PROJECT_DISCOVERY_GRANTS.host],
      params: Params,
      result: Result,
      error: inherentOperationErrorSchema([
        CORE_WORKSPACE_EXTERNAL_PROJECT_DISCOVERY_FAILED_CODE,
      ]),
    }),
  });
