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
import { gatewayHttpStatus } from './gateway';
import { GatewayLlmJson } from './llm';
import { messageOf } from './log-safe';

/**
 * Transcript-grounded usefulness judging for DELIVERED memory injections
 * (CAN-2253, spec 02 Layer 1).
 *
 * Every other live quality signal (injection judge, calibration, offline
 * eval) measures topical relevance; none can distinguish a fact the agent
 * acted on from a fact restating what it already had. This module joins each
 * delivered injection back to the turn transcript it landed in (the
 * `canopy_injected_prompt`/`org_memory` audit record is the anchor), then
 * labels each injected fact in two tiers: a free trace prefilter that marks
 * facts with no behavioral trace as `unused`, and an LLM judge for the rest.
 *
 * Versioning contract (same as injection-judge.ts): the label definitions and
 * the anchored examples below ARE the rubric. Editing either requires bumping
 * {@link MEMORY_USEFULNESS_RUBRIC_VERSION}; judgments from different rubric
 * versions must never be pooled as if the labels meant the same thing.
 */

const logger = loggerFor('memory-usefulness-judge');

/** Bump on any change to labels, definitions, or anchored examples. */
export const MEMORY_USEFULNESS_RUBRIC_VERSION = 'v1-2026-08-12';

/** Labels the LLM judge may emit. */
export type UsefulnessLabel =
  | 'load_bearing'
  | 'corroborating'
  | 'unused'
  | 'contradicted';

/**
 * Persisted when the (search log, fact) pair could not be joined to an
 * anchored turn transcript. Counted, never silently dropped.
 */
export const USEFULNESS_JOIN_FAILED_LABEL = 'join_failed';
/**
 * Persisted when the judge call (or evidence encryption) failed for a fact.
 * The rolling 24h sampling allowance is derived from persisted judgment
 * rows, so a failed attempt must still leave a row — otherwise a log whose
 * facts all fail stays eligible on every 6h run and multiplies LLM spend
 * past the documented cap. A rubric bump re-opens these tuples like any
 * other.
 */
export const USEFULNESS_JUDGE_FAILED_LABEL = 'judge_failed';
/** judgeModel value for tier-0 verdicts recorded without any model call. */
export const USEFULNESS_PREFILTER_JUDGE_MODEL = 'trace-prefilter';
/** judgeModel value for join_failed rows recorded without any model call. */
export const USEFULNESS_JOIN_JUDGE_MODEL = 'join';

/**
 * Search logs judged per org per rolling 24h, enforced across runs: each run
 * counts the distinct logs already judged in-window under the current rubric
 * and samples only the remainder. A per-run cap would let the worker's 6h
 * cadence spend 4x the approved ≤20 logs/org/day budget (spec 02, Cost
 * envelope).
 */
export const USEFULNESS_SAMPLE_MAX_LOGS = 20;
/** Sampling window for delivered search logs judged in one run. */
export const USEFULNESS_SAMPLE_WINDOW_MS = 24 * 60 * 60_000;
/** Search → transcript join window after the search's createdAt. */
export const USEFULNESS_JOIN_WINDOW_MS = 30 * 60_000;
// Transcript uploads follow completed turns. Long coding turns can outlive
// the initial join window, so retry missing anchors before making a final label.
const USEFULNESS_JOIN_GRACE_MS = 6 * 60 * 60_000;
/**
 * Recent delivered logs scanned to find up to
 * {@link USEFULNESS_SAMPLE_MAX_LOGS} logs still carrying unjudged
 * (searchLog, fact, rubricVersion) tuples. Bounds the already-judged skip
 * scan.
 */
export const USEFULNESS_SAMPLE_SCAN_LOGS = 100;

/** Max fact characters shown to the judge; longer facts are truncated. */
export const USEFULNESS_FACT_MAX_CHARS = 600;
/** Max user-request characters shown to the judge. */
export const USEFULNESS_REQUEST_MAX_CHARS = 1200;
/** Max compacted-transcript characters shown to the judge. */
export const USEFULNESS_TRANSCRIPT_MAX_CHARS = 30_000;
/**
 * Budget reserved inside {@link USEFULNESS_TRANSCRIPT_MAX_CHARS} for the
 * following-user-message section, appended AFTER the main body is bounded so
 * an over-budget body can never push it off the end.
 */
export const USEFULNESS_FOLLOWING_REQUEST_MAX_CHARS = 3_000;
/**
 * Characters kept on each side of the first fact-token match when splicing an
 * agent-trace evidence excerpt into a bounded transcript (prefilter/judge
 * consistency: the tier-0 prefilter scans the FULL agent trace, so evidence
 * it accepted must be visible to the judge even when the compacted body
 * elided or truncated it away).
 */
export const USEFULNESS_EVIDENCE_WINDOW_RADIUS_CHARS = 1_000;
/**
 * Characters on each side of the trace match probed against the bounded main
 * body: the splice is skipped only when this probe already appears verbatim
 * there, so a match visible only in USER text (which the prefilter ignores)
 * or only in a compactor-truncated tool payload still gets its excerpt.
 */
export const USEFULNESS_EVIDENCE_PROBE_RADIUS_CHARS = 40;
/** Max evidence-quote characters persisted. */
export const USEFULNESS_EVIDENCE_MAX_CHARS = 500;

/** Turns fetched on the primary delivered_chat_id join path. */
export const USEFULNESS_CHAT_TURN_LIMIT = 10;
/** Turns scanned per log on the anchor-text fallback path. */
export const USEFULNESS_FALLBACK_TURN_LIMIT = 25;

/**
 * Rubric v1 (see MEMORY_USEFULNESS_RUBRIC_VERSION). The label definitions and
 * the four anchored examples are the contract; editing either requires a
 * version bump. One vote per fact — there is no decision boundary to defend
 * here, unlike the injection judge's tau-adjacent candidates.
 */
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
  /** Truncated to {@link USEFULNESS_EVIDENCE_MAX_CHARS}; null when absent. */
  evidenceQuote: string | null;
  /** Clamped into [0, 1]. */
  confidence: number;
  inputTokens: number;
  outputTokens: number;
}

/**
 * The narrow JSON-completion surface required by the usefulness judge.
 * Keeping the concrete verdict in this port lets tests implement a type-safe
 * scripted judge (same pattern as InjectionJudgeLlm).
 */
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

/**
 * One usefulness vote through the shared gateway LlmJson plumbing (schema-
 * forced JSON, one repair retry, shared concurrency semaphore,
 * MEMORY_AI_GATEWAY_API_KEY attribution). Throws when the verdict cannot be
 * parsed even after repair; callers skip the fact.
 */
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

// ---------------------------------------------------------------------------
// Turn-body JSONL parsing: anchor verification, user request, agent trace.
// ---------------------------------------------------------------------------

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
    } catch {
      // Non-JSON lines carry no structured records.
    }
  }
  return lines;
}

function recordType(value: Record<string, unknown>): string {
  const type = value['type'] ?? value['kind'];
  return typeof type === 'string' ? type : '';
}

/**
 * Rendered `<org_memory>` block texts from the turn body's
 * `canopy_injected_prompt` records of kind `org_memory` — the audit anchor
 * proving the injection reached this turn's prompt.
 */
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

/**
 * The user's visible request for this turn: the desktop's synthetic
 * `canopy_user_prompt` record's original text, falling back to the first
 * user-role message's plain text blocks (tool_result traffic excluded).
 */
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

/**
 * The agent's behavioral trace for the tier-0 prefilter: assistant text plus
 * tool-call names and arguments. Deliberately EXCLUDED: user-message text
 * (the user mentioning a fact is not the agent using it), tool results
 * (environment output, not agent behavior), and every `canopy_injected_prompt`
 * record — the injected `org_memory` block itself trivially contains each
 * fact's tokens and would defeat the prefilter.
 */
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

// ---------------------------------------------------------------------------
// Tier 0 trace prefilter.
// ---------------------------------------------------------------------------

/**
 * Distinctive tokens for one fact: the memory engine's selective-term
 * extraction over the fact text plus the fact's linked entity canonical
 * names, normalized names, and aliases (lowercased, min 3 chars).
 */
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

/**
 * True when any distinctive token appears in the agent trace
 * (case-insensitive substring). An empty token list never matches — callers
 * must send those facts to the LLM instead of marking them unused for free.
 */
export function traceContainsAnyToken(
  traceText: string,
  tokens: string[],
): boolean {
  if (tokens.length === 0) return false;
  const lower = traceText.toLowerCase();
  return tokens.some((token) => lower.includes(token));
}

// ---------------------------------------------------------------------------
// Search → transcript join.
// ---------------------------------------------------------------------------

/** One candidate turn row projected for anchor scanning and compaction. */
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
  /** Restrict to one chat (primary delivered_chat_id join path) when set. */
  clientChatId: string | null;
  /**
   * The searching user (memory_search_logs.user_id). Both join paths are
   * scoped to this user's turns: the fallback window scan is not chat-scoped,
   * so without it the same fact injected for two members could anchor another
   * member's turn and mis-attribute the judgment.
   */
  createdByUserId: number;
  from: Date;
  to: Date;
  limit: number;
}

/**
 * The transcript surface judged turns are read through; injected so tests can
 * script turns. The prisma-backed default applies the same owner-type,
 * event-type, and memory-excluded predicate as the ingestion episode
 * assembler (memory-worker assembleEpisode).
 */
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

/**
 * Bound a compacted body to at most `budget` chars, keeping the head plus a
 * larger tail (~1/3 head, ~2/3 tail) joined by an explicit elision marker
 * line. Use/contradiction evidence concentrates late in a turn — the final
 * response and late tool calls — which a head-only prefix slice would drop.
 */
export function boundTranscriptBody(fullBody: string, budget: number): string {
  if (fullBody.length <= budget) return fullBody;
  // Reserve marker space using the worst-case digit count (the full body
  // length) so the real, shorter marker can only come in under budget.
  const markerReserve = elisionMarker(fullBody.length).length + 2;
  const available = budget - markerReserve;
  if (available <= 0) return fullBody.slice(0, Math.max(0, budget));
  const headChars = Math.floor(available / 3);
  const tailChars = available - headChars;
  const elided = fullBody.length - headChars - tailChars;
  return `${fullBody.slice(0, headChars)}\n${elisionMarker(elided)}\n${fullBody.slice(-tailChars)}`;
}

/** Earliest index of any (lowercased) token in `text`, or -1. */
function firstTokenMatchIndex(text: string, tokens: string[]): number {
  const lower = text.toLowerCase();
  let first = -1;
  for (const token of tokens) {
    const index = lower.indexOf(token);
    if (index !== -1 && (first === -1 || index < first)) first = index;
  }
  return first;
}

/**
 * Compacted judge transcript: the anchored turn rendered through the
 * ingestion chunker's turn compaction (tool traffic bounded, thinking
 * dropped), bounded to {@link USEFULNESS_TRANSCRIPT_MAX_CHARS} total.
 *
 * Structure-aware bounding, not a prefix slice:
 * - The following turn's user message gets its own reserved budget
 *   ({@link USEFULNESS_FOLLOWING_REQUEST_MAX_CHARS}) and is appended AFTER
 *   the main body is bounded, so it is never dropped.
 * - An over-budget main body keeps its head plus a larger tail with an
 *   explicit elision marker (see {@link boundTranscriptBody}).
 * - When `factTokens` match `agentTrace` — the SAME content the tier-0
 *   prefilter scanned (full tool arguments, user text excluded) — and a short
 *   probe around that match is not already present verbatim in the bounded
 *   main, a ±{@link USEFULNESS_EVIDENCE_WINDOW_RADIUS_CHARS} excerpt around
 *   the first trace match is spliced in (main body re-bounded to keep the
 *   total within budget). This covers evidence in the elided middle, evidence
 *   beyond the compactor's tool-input truncation, and matches the compacted
 *   main shows only inside user text.
 */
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

  // Prefilter/judge consistency: the tier-0 prefilter scans the FULL agent
  // trace, while `fullBody` bounds tool inputs (compactor truncation) and
  // includes user text the prefilter ignores. Splice a bounded excerpt from
  // the same content the prefilter matched, unless a short probe around that
  // match is already present verbatim in the bounded main.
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

// ---------------------------------------------------------------------------
// Per-organization judging run.
// ---------------------------------------------------------------------------

export interface RunUsefulnessJudgingOptions {
  signal?: AbortSignal;
  /** Injected for tests; defaults to the shared AI Gateway JSON client. */
  llm?: UsefulnessJudgeLlm;
  /** Injected for tests; defaults to the prisma-backed transcript source. */
  transcripts?: UsefulnessTranscriptSource;
  /** Injected for tests; defaults to process.env. */
  env?: TelemetryEnv;
  /** Injected for tests; defaults to the wall clock. */
  now?: () => Date;
}

export interface UsefulnessJudgingResult {
  skipped: 'disabled' | null;
  /** Sampled logs still carrying unjudged tuples that this run processed. */
  sampledLogs: number;
  /** Facts labeled by the LLM judge (tier 1). */
  judgedFacts: number;
  /** Facts labeled unused for free by the trace prefilter (tier 0). */
  prefilteredUnused: number;
  /** (searchLog, fact) pairs recorded join_failed. */
  joinFailed: number;
  /** Persisted labels → counts (join_failed included). Never fact text. */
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

/**
 * AAD binding an encrypted evidence quote to its judgment row's immutable
 * scope, mirroring the search-log query-text convention
 * (`memory-search-log:v1:${org}:${user}`). searchLogId is deliberately NOT
 * bound: the FK is ON DELETE SET NULL, and an AAD built from a mutable column
 * would orphan decryptability the moment the source log's TTL fires — the
 * daily sweep, which NULLs both evidence columns on searchLogId-less rows, is
 * the retention mechanism instead.
 */
export function usefulnessEvidenceAad(
  organizationId: number,
  factId: string,
): string {
  return `memory-usefulness-evidence:v1:${organizationId}:${factId}`;
}

/** Same `v<N>` → N parse the search-log write path applies (search-log.ts). */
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

/**
 * One usefulness judging run for an organization: sample delivered,
 * non-holdout search logs from the last 24h that still carry unjudged
 * (searchLog, fact, rubricVersion) tuples — at most
 * {@link USEFULNESS_SAMPLE_MAX_LOGS} per rolling 24h across runs, so this
 * run's allowance shrinks by the distinct logs already judged in-window —
 * join each to its anchored turn transcript, prefilter facts with no
 * behavioral trace, judge the rest with the LLM, and persist one judgment
 * row per tuple (unique-constraint idempotent). The returned counters carry
 * label counts and token totals only — never fact or transcript text — so
 * the worker pass logs them verbatim as `memory.usefulness.org_done`.
 */
export async function runUsefulnessJudging(
  organizationId: number,
  options: RunUsefulnessJudgingOptions = {},
): Promise<UsefulnessJudgingResult> {
  const { signal } = options;
  signal?.throwIfAborted();
  // Hard gate, read per run: judging spends judge-model tokens, so the pass
  // is OFF unless the environment explicitly opts in.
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

  // Rolling daily cap, enforced ACROSS runs: the worker's 6h cadence would
  // otherwise multiply the approved ≤USEFULNESS_SAMPLE_MAX_LOGS logs/org/day
  // budget by 4. Distinct logs already judged in-window under the current
  // rubric shrink this run's allowance; searchLogId-less rows (TTL'd source
  // logs, necessarily older than the window) are excluded.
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

  // Delivered population only: outcome-attributed 'delivered' rows, plus the
  // pre-CAN-2252 legacy shape (delivered_at set, no outcome). Holdout rows
  // are excluded — a withheld injection has no delivery to judge.
  // A log younger than the join window may precede its turn's debounced
  // transcript upload; judging it now would persist join_failed permanently
  // (the tuple never retries under this rubric). Only sample logs old enough
  // for the full [createdAt, +USEFULNESS_JOIN_WINDOW_MS] window to have
  // elapsed, so the anchor turn has had every chance to land.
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

  // Skip (searchLog, fact, rubricVersion) tuples already judged; a rubric
  // bump deliberately makes older logs eligible again.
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
      // Org-scoped like every other read in this run: the fact text goes
      // outbound to the judge and into an org-labeled row, so a stale or
      // mismatched id in injected_fact_ids must never cross tenants.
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
    // Primary join: delivered_chat_id → transcript_turns.client_chat_id.
    // Fallback for rows without delivered_chat_id: scan candidate turns in
    // the window for the org_memory block-text anchor directly, bounded by
    // the per-log turn limit and the 20-log sample cap.
    // TODO(CAN-2253): delete this fallback branch (clientChatId: null) 30
    // days after the CAN-2252 delivered_chat_id attribution has deployed;
    // every fresh delivered log then carries delivered_chat_id.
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

    // Anchor verification: the decrypted body must contain an org_memory
    // canopy_injected_prompt record whose text contains the injected facts'
    // texts. Absent anchor → join_failed, counted, never silently dropped.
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
          // Fact row missing (never expected — facts are expired, not
          // deleted) or its text absent from the anchored block.
          rows.push(joinFailedRow(factId));
          continue;
        }
        anchoredFacts.push(fact);
      }

      // Tier 0 — trace prefilter (no LLM cost): a fact whose distinctive
      // tokens never appear in the agent's output or tool arguments is
      // unused; the user mentioning it does not count.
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

      // Tier 1 — LLM judge over the compacted turn transcript, plus the
      // immediately following turn's user message when one exists in-window
      // (same chat only).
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
          // Per fact: the bounded transcript can differ when this fact's
          // prefilter evidence is invisible in the compacted main (elided
          // middle, truncated tool payload) and needs an agent-trace excerpt
          // spliced in — sourced from the same trace the prefilter scanned.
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
            // The cited span is decrypted-transcript content: persist it only
            // envelope-encrypted (same mechanism as the search log's
            // query_text_encrypted / query_key_version). Nothing decrypts it
            // yet; the daily sweep crypto-shreds it once the source search
            // log's 90-day TTL fires.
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
            // A verdict that failed (even after the LlmJson repair pass) or
            // an evidence-encryption failure still persists a judge_failed
            // marker row: without it the log would not count against the
            // rolling 24h allowance and would be re-sampled every run.
            // The verdict failure can be a JSON.parse error quoting model
            // output; keep the log message-free. The gateway HTTP status (if
            // any) is an allowlisted number, so a 401 is distinguishable from
            // an exhausted 429.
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
      // skipDuplicates + the (searchLogId, factId, rubricVersion) unique
      // constraint make concurrent or repeated runs idempotent.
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

  // The worker pass logs memory.usefulness.org_done with this result (label
  // counts and token totals only — never fact or transcript text), mirroring
  // the calibration pass's org_done logging.
  return result;
}
