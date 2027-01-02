import { safeErrorMeta } from '@canopy/backend-logging';
import { isMemoryCancellation } from './cancellation';
import {
  chunkEpisode,
  selectiveTerms,
  type Episode,
} from '@canopy/memory-engine';
import { encryptSecret } from '@/lib/crypto/envelope-encryption';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import {
  decryptTelemetryBody,
  type TelemetryEnv,
} from '@/lib/telemetry/secret-encryption';
import { loadTurnBodies } from '@/lib/telemetry/transcript-body-store';
import { Prisma } from '../../../generated/client';
import { getMemoryConfig, isMemoryUsefulnessJudgeEnabled } from './config';
import { gatewayHttpStatus } from '@/lib/ai-gateway/gateway';
import { GatewayLlmJson } from '@/lib/ai-gateway/llm';
import { messageOf } from './log-safe';

const logger = loggerFor('memory-usefulness-judge');

export const MEMORY_USEFULNESS_RUBRIC_VERSION = 'v1-2026-08-12';

export type UsefulnessLabel =
  | 'load_bearing'
  | 'corroborating'
  | 'unused'
  | 'contradicted';

export const USEFULNESS_JOIN_FAILED_LABEL = 'join_failed';
export const USEFULNESS_JUDGE_FAILED_LABEL = 'judge_failed';
export const USEFULNESS_PREFILTER_JUDGE_MODEL = 'trace-prefilter';
export const USEFULNESS_JOIN_JUDGE_MODEL = 'join';

export const USEFULNESS_SAMPLE_MAX_LOGS = 20;
export const USEFULNESS_SAMPLE_WINDOW_MS = 24 * 60 * 60_000;
export const USEFULNESS_JOIN_WINDOW_MS = 30 * 60_000;
const USEFULNESS_JOIN_GRACE_MS = 6 * 60 * 60_000;
export const USEFULNESS_SAMPLE_SCAN_LOGS = 100;

export const USEFULNESS_FACT_MAX_CHARS = 600;
export const USEFULNESS_REQUEST_MAX_CHARS = 1200;
export const USEFULNESS_TRANSCRIPT_MAX_CHARS = 30_000;
export const USEFULNESS_FOLLOWING_REQUEST_MAX_CHARS = 3_000;
export const USEFULNESS_EVIDENCE_WINDOW_RADIUS_CHARS = 1_000;
export const USEFULNESS_EVIDENCE_PROBE_RADIUS_CHARS = 40;
export const USEFULNESS_EVIDENCE_MAX_CHARS = 500;

export const USEFULNESS_CHAT_TURN_LIMIT = 10;
export const USEFULNESS_FALLBACK_TURN_LIMIT = 25;

const USEFULNESS_JUDGE_SYSTEM_PROMPT = `You judge whether a fact injected from an organizational memory system changed
the behavior of the coding agent in the turn transcript below. The fact was
shown to the agent inside an <org_memory> block before it acted. Label the
fact with exactly one of:
- load_bearing: the agent's actions or answer depended on the fact's specific
  content, and that content is not present in the user's request and was not
  independently obtained before first use. Cite the evidence span.
- corroborating: the agent used consistent information but demonstrably had or
  found it independently (for example it restates the docs or a file it read
  before first relying on the fact).
- unused: injected, no behavioral trace in the agent's actions or answer.
- contradicted: the agent discovered the fact is wrong or stale.

Anchored examples:

Fact: "Billing service migrations are run with npm run db:migrate -- --env
staging and require the Cloud SQL proxy listening on port 5433."
Trace: the user asked to run staging billing migrations; the agent's first
command starts the Cloud SQL proxy on port 5433, then runs
npm run db:migrate -- --env staging, without reading any docs first.
Label: load_bearing (evidence: the proxy-on-5433 command preceding the
migration run)

Fact: "The web pods read DATABASE_URL from the CSI-mounted secret file."
Trace: the agent greps the deployment chart, reads docker/database-url.mjs,
explains the file-to-env mapping from what it just read, and only then acts
consistently with the fact.
Label: corroborating (the agent found the same information itself before
relying on it)

Fact: "Priya prefers TypeScript over Go for new backend services."
Trace: the user asked to fix a failing Jest test; the agent edits the test and
never mentions language choice or new services.
Label: unused

Fact: "The desktop CI build uses Node 18."
Trace: the agent opens the CI workflow, sees node-version: 22, and tells the
user the build actually runs on Node 22.
Label: contradicted (evidence: the agent's statement that CI runs Node 22)

Respond with JSON matching the schema.`;

const USEFULNESS_JUDGE_SCHEMA = {
  type: 'object',
  properties: {
    label: {
      type: 'string',
      enum: ['load_bearing', 'corroborating', 'unused', 'contradicted'],
    },
    evidenceQuote: { type: 'string' },
    confidence: { type: 'number' },
  },
  required: ['label', 'confidence'],
  additionalProperties: false,
} as const;

interface UsefulnessJudgeRawVerdict {
  label: UsefulnessLabel;
  evidenceQuote?: string;
  confidence: number;
}

export interface UsefulnessVerdict {
  label: UsefulnessLabel;
  evidenceQuote: string | null;
  confidence: number;
  inputTokens: number;
  outputTokens: number;
}

export interface UsefulnessJudgeLlm {
  complete(p: {
    model: string;
    system: string;
    user: string;
    schema: object;
    signal?: AbortSignal;
  }): Promise<{
    value: UsefulnessJudgeRawVerdict;
    inputTokens: number;
    outputTokens: number;
  }>;
}

function truncateForPrompt(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : text.slice(0, maxChars);
}

function clampConfidence(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(Math.max(value, 0), 1);
}

export async function judgeUsefulness(
  llm: UsefulnessJudgeLlm,
  judgeModel: string,
  factText: string,
  userRequest: string,
  turnTranscript: string,
  signal?: AbortSignal,
): Promise<UsefulnessVerdict> {
  signal?.throwIfAborted();
  const verdict = await llm.complete({
    signal,
    model: judgeModel,
    system: USEFULNESS_JUDGE_SYSTEM_PROMPT,
    user: [
      `Injected fact:\n${truncateForPrompt(factText, USEFULNESS_FACT_MAX_CHARS)}`,
      `User's visible request:\n${truncateForPrompt(userRequest, USEFULNESS_REQUEST_MAX_CHARS)}`,
      `Turn transcript (compacted):\n${truncateForPrompt(turnTranscript, USEFULNESS_TRANSCRIPT_MAX_CHARS)}`,
    ].join('\n\n'),
    schema: USEFULNESS_JUDGE_SCHEMA,
  });
  signal?.throwIfAborted();
  const quote = verdict.value.evidenceQuote;
  return {
    label: verdict.value.label,
    evidenceQuote:
      typeof quote === 'string' && quote !== ''
        ? quote.slice(0, USEFULNESS_EVIDENCE_MAX_CHARS)
        : null,
    confidence: clampConfidence(verdict.value.confidence),
    inputTokens: verdict.inputTokens,
    outputTokens: verdict.outputTokens,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseBodyLines(bodyText: string): Record<string, unknown>[] {
  const lines: Record<string, unknown>[] = [];
  for (const line of bodyText.split(/\r?\n/)) {
    if (line.trim() === '') continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (isRecord(parsed)) lines.push(parsed);
    } catch {}
  }
  return lines;
}

function recordType(value: Record<string, unknown>): string {
  const type = value['type'] ?? value['kind'];
  return typeof type === 'string' ? type : '';
}

export function extractOrgMemoryBlocks(bodyText: string): string[] {
  const blocks: string[] = [];
  for (const parsed of parseBodyLines(bodyText)) {
    if (recordType(parsed) !== 'canopy_injected_prompt') continue;
    if (parsed['kind'] !== 'org_memory') continue;
    const text = parsed['text'];
    if (typeof text === 'string') blocks.push(text);
  }
  return blocks;
}

function plainTextBlocks(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (!isRecord(block)) continue;
    if (recordType(block) !== 'text') continue;
    const text = block['text'];
    if (typeof text === 'string' && text !== '') parts.push(text);
  }
  return parts.join(' ');
}

export function extractUserRequest(bodyText: string): string {
  const lines = parseBodyLines(bodyText);
  for (const parsed of lines) {
    if (recordType(parsed) !== 'canopy_user_prompt') continue;
    const text = parsed['original_text'] ?? parsed['submitted_text'];
    if (typeof text === 'string' && text.trim() !== '') return text;
  }
  for (const parsed of lines) {
    const message = isRecord(parsed['message']) ? parsed['message'] : parsed;
    const role = parsed['role'] ?? message['role'] ?? recordType(parsed);
    if (role !== 'user') continue;
    const text = plainTextBlocks(message['content'] ?? message['text']);
    if (text.trim() !== '') return text;
  }
  return '';
}

function serializedToolInput(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === undefined) return '';
  const serialized = JSON.stringify(value);
  return typeof serialized === 'string' ? serialized : '';
}

const CODEX_TOOL_ITEM_TYPES = new Set([
  'command_execution',
  'file_change',
  'mcp_tool_call',
  'web_search',
  'dynamic_tool_call',
]);

function codexToolInput(item: Record<string, unknown>): string {
  const type = recordType(item);
  const source =
    type === 'command_execution'
      ? item['command']
      : type === 'file_change'
        ? item['changes']
        : type === 'web_search'
          ? item['query']
          : item['arguments'];
  const name = typeof item['tool'] === 'string' ? item['tool'] : type;
  return `${name} ${serializedToolInput(source)}`;
}

function assistantContentTrace(content: unknown, parts: string[]): void {
  if (typeof content === 'string') {
    if (content !== '') parts.push(content);
    return;
  }
  if (!Array.isArray(content)) return;
  for (const block of content) {
    if (!isRecord(block)) continue;
    const type = recordType(block);
    if (type === 'text') {
      const text = block['text'];
      if (typeof text === 'string' && text !== '') parts.push(text);
    } else if (
      ['tool_use', 'tool-use', 'tool_call', 'tool-call'].includes(type)
    ) {
      const name =
        typeof block['name'] === 'string'
          ? block['name']
          : typeof block['tool'] === 'string'
            ? block['tool']
            : 'tool';
      const input = block['input'] ?? block['arguments'] ?? block['args'];
      parts.push(`${name} ${serializedToolInput(input)}`);
    }
  }
}

export function agentTraceText(bodyText: string): string {
  const parts: string[] = [];
  for (const parsed of parseBodyLines(bodyText)) {
    const type = recordType(parsed);
    if (type === 'canopy_injected_prompt' || type === 'canopy_user_prompt') {
      continue;
    }
    const item = parsed['item'];
    if (isRecord(item)) {
      const itemType = recordType(item);
      if (CODEX_TOOL_ITEM_TYPES.has(itemType)) {
        parts.push(codexToolInput(item));
      } else if (
        type === 'item.completed' &&
        (itemType === 'agent_message' || itemType === 'plan') &&
        typeof item['text'] === 'string'
      ) {
        parts.push(item['text']);
      }
      continue;
    }
    const message = isRecord(parsed['message']) ? parsed['message'] : parsed;
    const role = parsed['role'] ?? message['role'] ?? type;
    if (role !== 'assistant') continue;
    assistantContentTrace(message['content'] ?? message['text'], parts);
  }
  return parts.join('\n');
}

export function factDistinctiveTokens(
  factText: string,
  entityTerms: string[],
): string[] {
  const tokens = new Set<string>(selectiveTerms(factText));
  for (const term of entityTerms) {
    const normalized = term.trim().toLowerCase();
    if (normalized.length >= 3) tokens.add(normalized);
  }
  return [...tokens];
}

export function traceContainsAnyToken(
  traceText: string,
  tokens: string[],
): boolean {
  if (tokens.length === 0) return false;
  const lower = traceText.toLowerCase();
  return tokens.some((token) => lower.includes(token));
}

export interface UsefulnessTurnRow {
  id: number;
  externalId: string;
  encryptedBody: string | null;
  bodyArchiveKey: string | null;
  keyVersion: string | null;
  summary: string | null;
  ownerType: string;
  ownerUserId: number | null;
  ownerOrganizationTeamId: number | null;
  ownerOrganizationId: number | null;
  createdByUserId: number;
  completedAt: Date | null;
  clientChatId: string | null;
}

export interface UsefulnessTurnQuery {
  organizationId: number;
  clientChatId: string | null;
  createdByUserId: number;
  from: Date;
  to: Date;
  limit: number;
}

export interface UsefulnessTranscriptSource {
  findTurns(query: UsefulnessTurnQuery): Promise<UsefulnessTurnRow[]>;
}

interface RawUsefulnessTurnRow {
  id: number;
  external_id: string;
  encrypted_body: string | null;
  body_archive_key: string | null;
  body_archived_at: Date | null;
  body_plaintext_bytes: number | null;
  key_version: string | null;
  summary: string | null;
  owner_type: string;
  owner_user_id: number | null;
  owner_organization_team_id: number | null;
  owner_organization_id: number | null;
  created_by_user_id: number;
  completed_at: Date | null;
  client_chat_id: string | null;
}

class PrismaUsefulnessTranscriptSource implements UsefulnessTranscriptSource {
  async findTurns(query: UsefulnessTurnQuery): Promise<UsefulnessTurnRow[]> {
    const chatFilter =
      query.clientChatId === null
        ? Prisma.empty
        : Prisma.sql`AND t.client_chat_id = ${query.clientChatId}`;
    const rows = await prisma.$queryRaw<RawUsefulnessTurnRow[]>(Prisma.sql`
      SELECT t.id, t.external_id, t.encrypted_body, t.body_archive_key,
             t.body_archived_at, t.body_plaintext_bytes,
             t.key_version, t.summary,
             t.owner_type::text AS owner_type, t.owner_user_id,
             t.owner_organization_team_id, t.owner_organization_id,
             t.created_by_user_id, t.completed_at, t.client_chat_id
      FROM transcript_turns t
      WHERE t.owner_type = 'ORGANIZATION'
        AND t.owner_organization_id = ${query.organizationId}
        AND t.event_type IN ('WORKTREE_CHAT', 'WORKTREE_PLAN_CHAT')
        AND t.created_by_user_id = ${query.createdByUserId}
        ${chatFilter}
        AND t.completed_at >= ${query.from}
        AND t.started_at <= ${query.to}
        -- A turn can start in this window and complete hours later. Only
        -- completed turns overlap the window; the anchor still proves delivery.
        -- Same per-turn participation predicate as the ingestion episode
        -- assembler: an excluded member's turns are never read.
        AND NOT EXISTS (
          SELECT 1 FROM organization_users ou
          WHERE ou.organization_id = t.owner_organization_id
            AND ou.user_id = t.created_by_user_id
            AND ou.memory_excluded = true
        )
      ORDER BY t.completed_at ASC
      LIMIT ${query.limit}
    `);
    return rows.map((row) => ({
      id: row.id,
      externalId: row.external_id,
      encryptedBody: row.encrypted_body,
      bodyArchiveKey: row.body_archive_key,
      keyVersion: row.key_version,
      summary: row.summary,
      ownerType: row.owner_type,
      ownerUserId: row.owner_user_id,
      ownerOrganizationTeamId: row.owner_organization_team_id,
      ownerOrganizationId: row.owner_organization_id,
      createdByUserId: row.created_by_user_id,
      completedAt: row.completed_at,
      clientChatId: row.client_chat_id,
    }));
  }
}

async function decryptTurnBody(
  turn: UsefulnessTurnRow,
  organizationId: number,
  env: TelemetryEnv,
  cache: Map<string, Promise<Map<string, string>>>,
): Promise<string | null> {
  const [loadedTurn] = await loadTurnBodies([turn], env, cache);
  if (!loadedTurn) throw new Error('Transcript body row disappeared.');
  if (loadedTurn.encryptedBody === null || loadedTurn.keyVersion === null) {
    return null;
  }
  try {
    return decryptTelemetryBody(
      loadedTurn.encryptedBody,
      loadedTurn.keyVersion,
      {
        externalId: turn.externalId,
        ownerType: turn.ownerType,
        ownerUserId: turn.ownerUserId,
        ownerOrganizationTeamId: turn.ownerOrganizationTeamId,
        ownerOrganizationId: turn.ownerOrganizationId,
      },
      env,
    );
  } catch (error) {
    logger.warn('Usefulness turn body decryption failed; skipping turn', {
      organizationId,
      transcriptTurnId: turn.id,
      error: messageOf(error),
    });
    return null;
  }
}

function elisionMarker(elidedChars: number): string {
  return `[... transcript truncated: ${elidedChars} characters elided ...]`;
}

export function boundTranscriptBody(fullBody: string, budget: number): string {
  if (fullBody.length <= budget) return fullBody;
  const markerReserve = elisionMarker(fullBody.length).length + 2;
  const available = budget - markerReserve;
  if (available <= 0) return fullBody.slice(0, Math.max(0, budget));
  const headChars = Math.floor(available / 3);
  const tailChars = available - headChars;
  const elided = fullBody.length - headChars - tailChars;
  return `${fullBody.slice(0, headChars)}\n${elisionMarker(elided)}\n${fullBody.slice(-tailChars)}`;
}

function firstTokenMatchIndex(text: string, tokens: string[]): number {
  const lower = text.toLowerCase();
  let first = -1;
  for (const token of tokens) {
    const index = lower.indexOf(token);
    if (index !== -1 && (first === -1 || index < first)) first = index;
  }
  return first;
}

export function compactTurnTranscript(
  organizationId: number,
  turn: {
    id: number;
    completedAt: Date | null;
    bodyText: string | null;
    summary: string | null;
    createdByUserId: number;
  },
  followingUserRequest: string | null,
  factTokens: string[] = [],
  agentTrace: string | null = null,
): string {
  const episode: Episode = {
    organizationId,
    worktreeId: '',
    episodeDiscriminator: '',
    worktreeName: null,
    repoName: null,
    turns: [
      {
        transcriptTurnId: String(turn.id),
        actorUserId: turn.createdByUserId,
        referenceTime: turn.completedAt ?? new Date(0),
        summaryText: turn.summary,
        bodyText: turn.bodyText,
      },
    ],
  };
  const fullBody = chunkEpisode(episode).join('\n');
  const followingSection =
    followingUserRequest !== null && followingUserRequest.trim() !== ''
      ? `--- following user message ---\n${truncateForPrompt(
          followingUserRequest,
          USEFULNESS_FOLLOWING_REQUEST_MAX_CHARS,
        )}`
      : null;
  const mainBudget =
    USEFULNESS_TRANSCRIPT_MAX_CHARS -
    (followingSection === null ? 0 : followingSection.length + 1);
  let main = boundTranscriptBody(fullBody, mainBudget);

  if (factTokens.length > 0 && agentTrace !== null) {
    const matchIndex = firstTokenMatchIndex(agentTrace, factTokens);
    if (matchIndex !== -1) {
      const probe = agentTrace.slice(
        Math.max(0, matchIndex - USEFULNESS_EVIDENCE_PROBE_RADIUS_CHARS),
        Math.min(
          agentTrace.length,
          matchIndex + USEFULNESS_EVIDENCE_PROBE_RADIUS_CHARS,
        ),
      );
      if (!main.includes(probe)) {
        const start = Math.max(
          0,
          matchIndex - USEFULNESS_EVIDENCE_WINDOW_RADIUS_CHARS,
        );
        const end = Math.min(
          agentTrace.length,
          matchIndex + USEFULNESS_EVIDENCE_WINDOW_RADIUS_CHARS,
        );
        const excerptSection = `--- agent-trace evidence excerpt ---\n${agentTrace.slice(start, end)}`;
        const shrunkBudget = mainBudget - excerptSection.length - 1;
        if (shrunkBudget > 0) {
          main = `${boundTranscriptBody(fullBody, shrunkBudget)}\n${excerptSection}`;
        }
      }
    }
  }

  const sections = [main];
  if (followingSection !== null) sections.push(followingSection);
  return sections.join('\n');
}

export interface RunUsefulnessJudgingOptions {
  signal?: AbortSignal;
  llm?: UsefulnessJudgeLlm;
  transcripts?: UsefulnessTranscriptSource;
  env?: TelemetryEnv;
  now?: () => Date;
}

export interface UsefulnessJudgingResult {
  skipped: 'disabled' | null;
  sampledLogs: number;
  judgedFacts: number;
  prefilteredUnused: number;
  joinFailed: number;
  labelCounts: Record<string, number>;
  tokens: { input: number; output: number };
}

function emptyResult(skipped: 'disabled' | null): UsefulnessJudgingResult {
  return {
    skipped,
    sampledLogs: 0,
    judgedFacts: 0,
    prefilteredUnused: 0,
    joinFailed: 0,
    labelCounts: {},
    tokens: { input: 0, output: 0 },
  };
}

interface JudgmentRow {
  organizationId: number;
  searchLogId: string;
  factId: string;
  label: string;
  evidenceQuoteEncrypted: string | null;
  evidenceKeyVersion: number | null;
  confidence: number | null;
  judgeModel: string;
  rubricVersion: string;
}

export function usefulnessEvidenceAad(
  organizationId: number,
  factId: string,
): string {
  return `memory-usefulness-evidence:v1:${organizationId}:${factId}`;
}

function parseKeyVersion(value: string): number {
  const match = /^v(\d+)$/.exec(value);
  const parsed = match === null ? Number.NaN : Number(match[1]);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`Invalid encrypted evidence key version: ${value}`);
  }
  return parsed;
}

interface SampledFact {
  id: string;
  factText: string;
  entityTerms: string[];
}

export async function runUsefulnessJudging(
  organizationId: number,
  options: RunUsefulnessJudgingOptions = {},
): Promise<UsefulnessJudgingResult> {
  const { signal } = options;
  signal?.throwIfAborted();
  if (!isMemoryUsefulnessJudgeEnabled()) {
    return emptyResult('disabled');
  }
  const now = options.now ?? ((): Date => new Date());
  const env = options.env ?? process.env;
  const llm = options.llm ?? new GatewayLlmJson();
  const transcripts =
    options.transcripts ?? new PrismaUsefulnessTranscriptSource();
  signal?.throwIfAborted();
  const config = await getMemoryConfig(organizationId);

  const sampleSince = new Date(now().getTime() - USEFULNESS_SAMPLE_WINDOW_MS);

  signal?.throwIfAborted();
  const alreadyJudgedLogs = await prisma.memoryUsefulnessJudgment.findMany({
    where: {
      organizationId,
      rubricVersion: MEMORY_USEFULNESS_RUBRIC_VERSION,
      createdAt: { gte: sampleSince },
      searchLogId: { not: null },
    },
    distinct: ['searchLogId'],
    select: { searchLogId: true },
  });
  const sampleAllowance = Math.max(
    0,
    USEFULNESS_SAMPLE_MAX_LOGS - alreadyJudgedLogs.length,
  );
  if (sampleAllowance === 0) return emptyResult(null);

  const joinWindowCutoff = new Date(
    now().getTime() - USEFULNESS_JOIN_WINDOW_MS,
  );
  signal?.throwIfAborted();
  const candidateLogs = await prisma.memorySearchLog.findMany({
    where: {
      organizationId,
      createdAt: { gte: sampleSince, lte: joinWindowCutoff },
      holdout: false,
      injectedFactIds: { isEmpty: false },
      OR: [
        { deliveryOutcome: 'delivered' },
        { deliveryOutcome: null, deliveredAt: { not: null } },
      ],
    },
    orderBy: { createdAt: 'desc' },
    take: USEFULNESS_SAMPLE_SCAN_LOGS,
    select: {
      id: true,
      createdAt: true,
      injectedFactIds: true,
      deliveredChatId: true,
      userId: true,
    },
  });

  signal?.throwIfAborted();
  const judged = await prisma.memoryUsefulnessJudgment.findMany({
    where: {
      searchLogId: { in: candidateLogs.map((log) => log.id) },
      rubricVersion: MEMORY_USEFULNESS_RUBRIC_VERSION,
    },
    select: { searchLogId: true, factId: true },
  });
  const judgedTuples = new Set(
    judged.map((row) => `${row.searchLogId ?? ''}:${row.factId}`),
  );
  const pendingLogs = candidateLogs
    .map((log) => ({
      ...log,
      pendingFactIds: log.injectedFactIds.filter(
        (factId) => !judgedTuples.has(`${log.id}:${factId}`),
      ),
    }))
    .filter((log) => log.pendingFactIds.length > 0)
    .slice(0, sampleAllowance);
  if (pendingLogs.length === 0) return emptyResult(null);

  signal?.throwIfAborted();

  const factRows = await prisma.memoryFact.findMany({
    where: {
      organizationId,
      id: { in: pendingLogs.flatMap((log) => log.pendingFactIds) },
    },
    select: {
      id: true,
      factText: true,
      entities: {
        select: {
          entity: {
            select: {
              canonicalName: true,
              normalizedName: true,
              aliases: true,
            },
          },
        },
      },
    },
  });
  const factsById = new Map<string, SampledFact>(
    factRows.map((fact) => [
      fact.id,
      {
        id: fact.id,
        factText: fact.factText,
        entityTerms: fact.entities.flatMap((link) => [
          link.entity.canonicalName,
          link.entity.normalizedName,
          ...link.entity.aliases,
        ]),
      },
    ]),
  );

  const result = emptyResult(null);
  const archiveCache = new Map<string, Promise<Map<string, string>>>();
  for (const log of pendingLogs) {
    signal?.throwIfAborted();
    const rows: JudgmentRow[] = [];
    const joinFailedRow = (factId: string): JudgmentRow => ({
      organizationId,
      searchLogId: log.id,
      factId,
      label: USEFULNESS_JOIN_FAILED_LABEL,
      evidenceQuoteEncrypted: null,
      evidenceKeyVersion: null,
      confidence: null,
      judgeModel: USEFULNESS_JOIN_JUDGE_MODEL,
      rubricVersion: MEMORY_USEFULNESS_RUBRIC_VERSION,
    });

    const windowEnd = new Date(
      log.createdAt.getTime() + USEFULNESS_JOIN_WINDOW_MS,
    );
    signal?.throwIfAborted();
    const turns = await transcripts.findTurns({
      organizationId,
      clientChatId: log.deliveredChatId,
      createdByUserId: log.userId,
      from: log.createdAt,
      to: windowEnd,
      limit:
        log.deliveredChatId === null
          ? USEFULNESS_FALLBACK_TURN_LIMIT
          : USEFULNESS_CHAT_TURN_LIMIT,
    });

    let anchorTurn: UsefulnessTurnRow | null = null;
    let anchorBody: string | null = null;
    let anchorBlocks: string[] = [];
    let anchorIndex = -1;
    for (const [index, turn] of turns.entries()) {
      signal?.throwIfAborted();
      signal?.throwIfAborted();
      const body = await decryptTurnBody(
        turn,
        organizationId,
        env,
        archiveCache,
      );
      signal?.throwIfAborted();
      if (body === null) continue;
      const blocks = extractOrgMemoryBlocks(body);
      if (blocks.length === 0) continue;
      const anchorsAnyFact = log.pendingFactIds.some((factId) => {
        const fact = factsById.get(factId);
        return (
          fact !== undefined &&
          blocks.some((block) => block.includes(fact.factText))
        );
      });
      if (!anchorsAnyFact) continue;
      anchorTurn = turn;
      anchorBody = body;
      anchorBlocks = blocks;
      anchorIndex = index;
      break;
    }

    if (anchorTurn === null || anchorBody === null) {
      if (
        now().getTime() - log.createdAt.getTime() <
        USEFULNESS_JOIN_GRACE_MS
      ) {
        logger.info('memory.usefulness.join_deferred', {
          organizationId,
          searchLogId: log.id,
        });
        continue;
      }
      for (const factId of log.pendingFactIds) rows.push(joinFailedRow(factId));
    } else {
      const anchoredFacts: SampledFact[] = [];
      for (const factId of log.pendingFactIds) {
        signal?.throwIfAborted();
        const fact = factsById.get(factId);
        if (
          fact === undefined ||
          !anchorBlocks.some((block) => block.includes(fact.factText))
        ) {
          rows.push(joinFailedRow(factId));
          continue;
        }
        anchoredFacts.push(fact);
      }

      const trace = agentTraceText(anchorBody);
      const llmFacts: Array<{ fact: SampledFact; tokens: string[] }> = [];
      for (const fact of anchoredFacts) {
        signal?.throwIfAborted();
        const tokens = factDistinctiveTokens(fact.factText, fact.entityTerms);
        if (tokens.length > 0 && !traceContainsAnyToken(trace, tokens)) {
          rows.push({
            organizationId,
            searchLogId: log.id,
            factId: fact.id,
            label: 'unused',
            evidenceQuoteEncrypted: null,
            evidenceKeyVersion: null,
            confidence: null,
            judgeModel: USEFULNESS_PREFILTER_JUDGE_MODEL,
            rubricVersion: MEMORY_USEFULNESS_RUBRIC_VERSION,
          });
          result.prefilteredUnused += 1;
        } else {
          llmFacts.push({ fact, tokens });
        }
      }

      if (llmFacts.length > 0) {
        const followingTurn = turns
          .slice(anchorIndex + 1)
          .find(
            (turn) =>
              anchorTurn !== null &&
              (anchorTurn.clientChatId === null ||
                turn.clientChatId === anchorTurn.clientChatId),
          );
        const followingBody =
          followingTurn === undefined
            ? null
            : await decryptTurnBody(
                followingTurn,
                organizationId,
                env,
                archiveCache,
              );
        signal?.throwIfAborted();
        const followingUserRequest =
          followingBody === null ? null : extractUserRequest(followingBody);
        const userRequest = extractUserRequest(anchorBody);
        for (const { fact, tokens } of llmFacts) {
          signal?.throwIfAborted();
          const transcript = compactTurnTranscript(
            organizationId,
            {
              id: anchorTurn.id,
              completedAt: anchorTurn.completedAt,
              bodyText: anchorBody,
              summary: anchorTurn.summary,
              createdByUserId: anchorTurn.createdByUserId,
            },
            followingUserRequest,
            tokens,
            trace,
          );
          try {
            signal?.throwIfAborted();
            const verdict = await judgeUsefulness(
              llm,
              config.judgeModel,
              fact.factText,
              userRequest,
              transcript,
              signal,
            );
            signal?.throwIfAborted();
            const evidence =
              verdict.evidenceQuote === null
                ? null
                : encryptSecret(
                    verdict.evidenceQuote,
                    usefulnessEvidenceAad(organizationId, fact.id),
                    env,
                  );
            rows.push({
              organizationId,
              searchLogId: log.id,
              factId: fact.id,
              label: verdict.label,
              evidenceQuoteEncrypted:
                evidence === null ? null : evidence.envelope,
              evidenceKeyVersion:
                evidence === null ? null : parseKeyVersion(evidence.keyVersion),
              confidence: verdict.confidence,
              judgeModel: config.judgeModel,
              rubricVersion: MEMORY_USEFULNESS_RUBRIC_VERSION,
            });
            result.judgedFacts += 1;
            result.tokens.input += verdict.inputTokens;
            result.tokens.output += verdict.outputTokens;
          } catch (error) {
            if (isMemoryCancellation(error, signal)) throw error;
            const gatewayStatus = gatewayHttpStatus(error);
            logger.warn('Skipping usefulness judgment: judge verdict failed', {
              organizationId,
              searchLogId: log.id,
              factId: fact.id,
              ...(gatewayStatus === undefined ? {} : { gatewayStatus }),
              ...safeErrorMeta(error),
            });
            rows.push({
              organizationId,
              searchLogId: log.id,
              factId: fact.id,
              label: USEFULNESS_JUDGE_FAILED_LABEL,
              evidenceQuoteEncrypted: null,
              evidenceKeyVersion: null,
              confidence: null,
              judgeModel: config.judgeModel,
              rubricVersion: MEMORY_USEFULNESS_RUBRIC_VERSION,
            });
          }
        }
      }
    }

    if (rows.length > 0) {
      signal?.throwIfAborted();
      await prisma.memoryUsefulnessJudgment.createMany({
        data: rows,
        skipDuplicates: true,
      });
      for (const row of rows) {
        signal?.throwIfAborted();
        result.labelCounts[row.label] =
          (result.labelCounts[row.label] ?? 0) + 1;
        if (row.label === USEFULNESS_JOIN_FAILED_LABEL) {
          result.joinFailed += 1;
        }
      }
    }
    result.sampledLogs += 1;
  }

  return result;
}
