import { z } from 'zod';
import {
  APP_ERROR_CODES,
  getAppErrorDefinition,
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
const count = z.int().nonnegative();
const correlation = { parentId: count, requestId: count };
const noSecret = (value: string): boolean =>
  findSharedTextCredentialRule(value) === null;
const label = z.string().min(1).max(512).refine(noSecret);
// L5 rulings (3)+(4), Dec 16: a closed character set (letters, marks, digits,
// ASCII space, - _ . , : ; ' ( ) / + &). A scheme run at the field start or
// after a non-letter, non-digit (a mark too) fails unless its colon is followed
// by a space, comma, semicolon or the end (`Note: x` passes; `HTTPS:)h` and
// `Time:10` do not). Per token (split on space , ; '): a bare lowercase scheme,
// drive letter, `./` start, or two `/` at one ( ) level (or across levels after
// a leading `/`) fails. `Guide (/deploy)(/review)` and `CI/CD(QA/QC)` pass.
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
// One logical id segment: no separator, control character, dot segment or
// leading drive letter, so a raw Windows path never passes as an id.
const segment = label
  .regex(/^[^/\\\p{Cc}]+$/u)
  .refine((value) => !/^(?:\.{1,2}$|[A-Za-z]:)/.test(value));
// Local and URL source ids retain spaces and Unicode after escaping separators.
// URL ids never pass userinfo, query strings or fragments.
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
// Not proof that skill bytes are secret-free (plan section 2, ruling 15:22):
// main's responder screens rendered links with markdown-to-jsx before replying.
function safeSkill(skill: { name: string; rawSkill: string }): boolean {
  return (
    scanSharedSkillForSecrets({
      skillName: skill.name,
      files: [{ path: 'SKILL.md', text: skill.rawSkill }],
    }) === null
  );
}
const failure = { code: z.enum(APP_ERROR_CODES), retryAt: count.optional() };
// Only an external wait error carries a retry time (AppErrorSchema).
const retryable = (value: z.output<z.ZodObject<typeof failure>>): boolean =>
  value.retryAt === undefined ||
  getAppErrorDefinition(value.code).recovery === 'wait';
const risk = z.strictObject({
  level: z.enum(CATALOG_SKILL_RISK_LEVELS),
  socketAlerts: count.nullable(),
});

// Build both discriminated unions from the same closed list. Keep the literal
// method paired with its own params and result in the inferred client types.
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
  // Only the original request number crosses. Main retains the rollback closure.
  call('undoSharedSkillInstall', z.strictObject({ recordId: count }), empty),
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
    // Keyed, as `risks` is: a bare list would share `result` with the
    // snapshot tuple, and the merged bounds walk would widen the tuple's cap.
    z.strictObject({ localIds: aliases }),
  ),
  call(
    'prepareSkillUninstall',
    local.extend({ context: context.optional() }),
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
      // Discovered frontmatter names, verbatim, so a display name may hold '/'.
      skillNames: z.array(display).max(CATALOG_SKILL_SOURCE_MAX_SKILLS),
    }),
    // Keyed so the record's cap has a path no other result shares: merged
    // union branches would otherwise leave `result` uncapped (CAN-9223).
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
