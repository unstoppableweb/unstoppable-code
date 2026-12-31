import { z } from 'zod';
import {
  getAppErrorDefinition,
  type AppErrorCode,
} from '../../../app-errors/catalog';
import { isInstallReceipt } from '../../../install-receipt';
import { findSharedTextCredentialRule } from '../../../shared-containers/capability-definitions';
import {
  MAX_SHARED_SKILL_BYTES,
  scanSharedSkillForSecrets,
} from '../../../skills';
import { boundedRecord } from '../../bounded-record';
import {
  CATALOG_SKILL_RISK_LEVELS,
  CATALOG_SKILL_SOURCE_MAX_SKILLS,
} from './skills';

const empty = z.strictObject({});
const PACKAGE_PUBLISH_MAX_FOLDERS = 500;
const count = z.int().nonnegative();
const correlation = { parentId: count, requestId: count };
const noSecret = (value: string): boolean =>
  findSharedTextCredentialRule(value) === null;
const label = z.string().min(1).max(512).refine(noSecret);
const DISPLAY_CHARS = /^[\p{L}\p{M}\p{N} \-_.,:;'()/+&]+$/u;
const pathToken = (token: string): boolean => {
  const across = token.startsWith('/');
  const counts = [0];
  let depth = 0;
  let total = 0;
  for (const char of token) {
    if (char === '(') counts[++depth] = 0;
    else if (char === ')') depth = Math.max(0, depth - 1);
    else if (char === '/') {
      const seen = (counts[depth] ?? 0) + 1;
      if (seen > 1 || (across && ++total > 1)) return true;
      counts[depth] = seen;
    }
  }
  return false;
};
const SCHEME_BODY = /(?:^|[^\p{L}\p{N}])\p{L}[\p{L}\p{N}+.-]*:(?![ ,;]|$)/u;
const hostPath = (candidate: string): boolean =>
  /^[a-z][a-z\d+.-]*:$/.test(candidate) ||
  /^\.{1,2}\/|^[a-z]:/i.test(candidate);
const display = label.refine(
  (value) =>
    value.length <= 512 &&
    DISPLAY_CHARS.test(value) &&
    !SCHEME_BODY.test(value) &&
    !value
      .split(/[ ,;']+/)
      .some((token) => pathToken(token) || token.split(/[()]+/).some(hostPath)),
);
const id = label.regex(/^[A-Za-z0-9._:-]+$/);
const remoteId = label.regex(/^[A-Za-z0-9-]+$/);
const externalId = z
  .string()
  .regex(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
const contentHash = z.string().regex(/^[a-f0-9]{64}$/);
const role = z.enum(['primary', 'dependency']);
const segment = label
  .regex(/^[^/\\\p{Cc}]+$/u)
  .refine((value) => !/^(?:\.{1,2}$|[A-Za-z]:)/.test(value));
const sourceId = segment.refine((value) =>
  /^(local|url):/.test(value)
    ? !/^(?:local|url):\.{0,2}$/.test(value) && !/^url:.*[?#@]/.test(value)
    : id.safeParse(value).success,
);
const localId = z
  .string()
  .max(1025)
  .refine((value) => {
    const [source, skill, ...extra] = value.split('/');
    return (
      !extra.length &&
      sourceId.safeParse(source).success &&
      segment.safeParse(skill).success
    );
  });
const context = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('personal') }),
  z.strictObject({
    kind: z.literal('organization'),
    organizationId: externalId,
  }),
]);
const snapshot = z.tuple([count, count, context]);
const aliases = z.array(localId).max(1000);
const receipt = z
  .strictObject({
    family: z.literal('skills'),
    remoteId,
    ownerContext: context,
    shareScope: z.enum(['private', 'team', 'organization']),
    hash: contentHash,
    authorizedAt: z.iso.datetime({ offset: true }).max(64),
    localResourceIds: aliases.optional(),
    uninstalledLocalResourceIds: aliases.optional(),
    localContentHashes: boundedRecord(
      z.record(localId, contentHash),
      1000,
    ).optional(),
    localResourceRoles: boundedRecord(z.record(localId, role), 1000).optional(),
    sharedByName: display.optional(),
    ownerName: display.optional(),
    teamName: display.optional(),
  })
  .refine(isInstallReceipt);
const binding = z.strictObject({ accountId: id, receipt });
export const SkillHostOriginPlanSchema = binding
  .extend({ destination: localId, previous: receipt })
  .refine(
    ({ receipt: next, previous, destination }) =>
      next.remoteId === previous.remoteId &&
      next.shareScope === previous.shareScope &&
      next.hash === previous.hash &&
      next.authorizedAt === previous.authorizedAt &&
      !next.uninstalledLocalResourceIds?.length &&
      JSON.stringify(next.ownerContext) ===
        JSON.stringify(previous.ownerContext) &&
      next.localResourceIds?.length === 1 &&
      next.localResourceIds[0] === destination,
  );
const plan = z.strictObject({ plan: SkillHostOriginPlanSchema });
const local = z.strictObject({ localId });
const utf8Bounded = (value: string): boolean =>
  new TextEncoder().encode(value).length <= MAX_SHARED_SKILL_BYTES;
const bytes = {
  name: display.max(128),
  contentHash,
  rawSkill: z.string().max(MAX_SHARED_SKILL_BYTES).refine(utf8Bounded),
};
function safeSkill(skill: { name: string; rawSkill: string }): boolean {
  return (
    scanSharedSkillForSecrets({
      skillName: skill.name,
      files: [{ path: 'SKILL.md', text: skill.rawSkill }],
    }) === null
  );
}
export const SKILL_HOST_FAILURE_CODES = [
  'app.unexpected',
  'input.not_accepted',
  'input.remote_provider_move_refused',
  'input.remote_pipeline_editor_refused',
  'input.remote_edit_refused',
  'input.remote_sidebar_change_refused',
  'input.remote_plan_change_refused',
  'input.remote_summary_refresh_refused',
  'input.remote_ignored_file_refused',
  'input.remote_delivery_change_refused',
  'input.worktree_branch_name_invalid',
  'app.runtime_unreachable',
  'external.runtime_unreachable',
  'external.sync_paused',
  'external.ai_credits_required',
  'external.ai_credits_budget_exhausted',
  'external.ai_credits_access_required',
  'external.ai_credits_owner_unavailable',
  'external.offline',
  'external.local_connection_interrupted',
  'external.request_too_large',
  'external.preference_change_unsent',
  'external.service_unavailable',
  'external.background_service_unavailable',
  'external.remote_background_service_unavailable',
  'external.rate_limited',
  'external.sign_in_required',
  'external.message_changed',
  'external.message_action_in_progress',
  'external.state_changed',
  'external.project_change_maybe_saved',
  'external.worktree_branch_name_taken',
  'external.worktree_branch_in_use',
  'external.worktree_branch_not_found',
  'external.bot_work_limit',
  'external.bot_work_limit_unreadable',
  'external.worktree_branch_changed',
  'external.worktree_recovery_required',
  'external.worktree_recovery_retryable',
  'external.worktree_recovery_cleanup',
  'external.worktree_recovery_unreadable',
  'external.disk_full',
  'external.removal_not_permitted',
  'external.chat_history_link_outside',
  'external.mcp_server_removal_refused',
  'external.mcp_refs_move_incomplete',
  'external.mcp_server_retirement_incomplete',
  'external.shared_plugin_version_unavailable',
  'external.shared_plugin_not_installed',
  'external.file_comment_unchangeable',
  'external.remote_request_timed_out',
  'external.sign_in_timed_out',
  'external.sign_in_incomplete',
  'external.browser_unavailable',
  'external.local_page_browser_unavailable',
  'external.local_page_folder_too_large',
  'external.sign_in_launch_failed',
  'external.github_token_locked',
  'external.sign_in_declined',
  'external.sign_in_code_expired',
  'external.setup_in_progress',
  'external.credential_store_unavailable',
  'external.copilot_access_required',
  'external.copilot_policy_blocked',
  'external.copilot_unavailable',
] as const satisfies readonly AppErrorCode[];
export type SkillHostFailureCode = (typeof SKILL_HOST_FAILURE_CODES)[number];
const skillHostFailureCodes: ReadonlySet<string> = new Set(
  SKILL_HOST_FAILURE_CODES,
);

function isSkillHostFailureCode(code: string): code is SkillHostFailureCode {
  return skillHostFailureCodes.has(code);
}

export function skillHostFailureCode(code: AppErrorCode): SkillHostFailureCode {
  return isSkillHostFailureCode(code) ? code : 'app.unexpected';
}
const failure = {
  code: z.enum(SKILL_HOST_FAILURE_CODES),
  retryAt: count.optional(),
};
const retryable = (value: z.output<z.ZodObject<typeof failure>>): boolean =>
  value.retryAt === undefined ||
  getAppErrorDefinition(value.code).recovery === 'wait';
const risk = z.strictObject({
  level: z.enum(CATALOG_SKILL_RISK_LEVELS),
  socketAlerts: count.nullable(),
});

type Strict<S extends z.core.$ZodLooseShape> = z.ZodObject<S, z.core.$strict>;
type Head<M extends string> = typeof correlation & { method: z.ZodLiteral<M> };
function call<const M extends string, P extends z.ZodType, R extends z.ZodType>(
  method: M,
  params: P,
  result: R,
): {
  item: Strict<Head<M> & { deadlineAtMs: typeof count; params: P }>;
  reply: Strict<Head<M> & { ok: z.ZodLiteral<true>; result: R }>;
} {
  const common = { ...correlation, method: z.literal(method) };
  return {
    item: z.strictObject({ ...common, deadlineAtMs: count, params }),
    reply: z.strictObject({ ...common, ok: z.literal(true), result }),
  };
}

const calls = [
  call(
    'recordSharedSkillInstall',
    z.strictObject({
      readId: count,
      remoteId,
      localId,
      localContentHash: contentHash.optional(),
      contextSnapshot: snapshot.optional(),
      role: role.optional(),
    }),
    z.strictObject({ recorded: z.boolean() }),
  ),
  call(
    'recordSkillRemoval',
    z
      .strictObject({ binding, localId })
      .refine(
        (value) =>
          value.binding.receipt.localResourceIds?.includes(value.localId) ===
          true,
      ),
    empty,
  ),
  call('applySkillInstallOriginCopy', plan, empty),
  call('undoSkillInstallOriginCopy', plan, empty),
  call(
    'recordSharedItemInstall.shared',
    z.strictObject({ remoteId, contentHash, localId }),
    empty,
  ),
  call(
    'recordSharedItemInstall.public',
    z.strictObject({ remoteId: externalId, contentHash, localId }),
    empty,
  ),
  call('recordSharedItemLocalUninstallDurably', local, empty),
  call('undoSharedSkillInstall', z.strictObject({ recordId: count }), empty),
  call(
    'approvePackagePublish',
    z.strictObject({
      gateId: z.uuid(),
      folders: z
        .array(
          z.strictObject({
            resourceId: z.string().min(1).max(512),
            localName: z.string().min(1).max(255),
            created: z.boolean(),
          }),
        )
        .max(PACKAGE_PUBLISH_MAX_FOLDERS),
    }),
    empty,
  ),
  call('skillResourceContextEnabled', empty, z.boolean()),
  call('skillContextSnapshot', empty, snapshot),
  call('assertSkillContextSnapshot', z.strictObject({ snapshot }), empty),
  call(
    'assertStoredSkillContext',
    local.extend({ projectId: id.optional(), context: context.optional() }),
    empty,
  ),
  call(
    'getSharedSkillInstallIds',
    z.strictObject({ remoteId, primaryOnly: z.boolean().optional() }),
    z.strictObject({ localIds: aliases }),
  ),
  call(
    'prepareSkillUninstall',
    local.extend({
      context: context.optional(),
      admission: z.string().min(1).max(512).optional(),
    }),
    binding.nullable(),
  ),
  call('hasSkillInstallReceipt', local, z.boolean()),
  call(
    'planSkillInstallOriginCopy',
    z.strictObject({ source: localId, destination: localId }),
    SkillHostOriginPlanSchema.nullable(),
  ),
  call('skillOriginBinding', plan, z.enum(['ours', 'foreign', 'unbound'])),
  call('skillOriginSnapshot', local, contentHash),
  call(
    'fetchRiskAssessment',
    z.strictObject({
      source: label.regex(/^(?!\.{1,2}\/)[\w.-]+\/(?!\.{1,2}$)[\w.-]+$/),
      skillNames: z.array(display).max(CATALOG_SKILL_SOURCE_MAX_SKILLS),
    }),
    z.strictObject({
      risks: boundedRecord(
        z.record(display, risk),
        CATALOG_SKILL_SOURCE_MAX_SKILLS,
      ),
    }),
  ),
  call(
    'reportInstallFailure',
    z
      .strictObject({
        ...failure,
        source: z.enum(['skill.install', 'skill.save_custom', 'skill.update']),
      })
      .refine(retryable),
    z.strictObject({
      appError: z
        .strictObject({
          ...failure,
          referenceId: z.string().regex(/^ERR-[0-9A-HJKMNP-TV-Z]{8}$/),
          occurredAt: count,
        })
        .refine(retryable)
        .optional(),
    }),
  ),
  call(
    'getSharedSkill',
    z.strictObject({ skillId: remoteId }),
    z
      .strictObject({
        ...bytes,
        id: remoteId,
        packageDigest: z
          .string()
          .regex(/^pp:v1:[A-Za-z0-9_-]{43}$/)
          .optional(),
      })
      .refine(safeSkill),
  ),
  call(
    'getPublicSkillShareSnapshot',
    z.strictObject({ externalId }),
    z.strictObject(bytes).refine(safeSkill),
  ),
  call(
    'getPublicCollectionShareSnapshot',
    z.strictObject({ externalId, skillId: externalId }),
    z.strictObject({
      contentHash,
      customSkills: z.tuple([
        z.strictObject({ ...bytes, id: externalId }).refine(safeSkill),
      ]),
    }),
  ),
  call('isInstalledSkillSourceId', z.strictObject({ sourceId }), z.boolean()),
] as const;

const [first, ...rest] = calls;
export const SkillHostRequestSchema = z.discriminatedUnion('method', [
  first.item,
  ...rest.map((entry) => entry.item),
]);
const success = z.discriminatedUnion('method', [
  first.reply,
  ...rest.map((entry) => entry.reply),
]);
const refused = z.strictObject({
  ...correlation,
  method: z.enum(calls.map((entry) => entry.item.shape.method.value)),
  ok: z.literal(false),
  reason: z.enum([
    'unavailable',
    'denied',
    'changed',
    'invalid',
    'expired',
    'failed',
    'outcomeUnknown',
  ]),
});
export const SkillHostReplySchema = z.discriminatedUnion('ok', [
  success,
  refused,
]);
export type SkillHostRequest = z.output<typeof SkillHostRequestSchema>;
export type SkillHostReply = z.output<typeof SkillHostReplySchema>;
