/**
 * Slice names for feedback-derived rows in `memory_eval_pairs`. Kept in a
 * dependency-free module so scripts and the calibration loader can name the
 * slices without importing prisma-backed mining code.
 */

/**
 * Pairs auto-derived from user "like" feedback. Like the `same_session`
 * slice, these rows are NOT human-reviewed before insert (see the
 * MemoryEvalPair schema note): the query text is the user's own search query,
 * decrypted from the search log they triggered, and the expected fact is one
 * they explicitly marked helpful.
 */
export const FEEDBACK_EVAL_SLICE = 'feedback';

/**
 * Positive pairs mined from near-miss search logs (gate closed but candidates
 * existed) where the LLM judge found a clearly relevant candidate. Corrects
 * the censoring bias of feedback-only mining: users can only rate facts that
 * were injected, so gate false-negatives never show up as feedback.
 */
export const FEEDBACK_JUDGE_EVAL_SLICE = 'feedback_judge';

/**
 * Negative pairs: retrieval should stay silent for this query, expressed as
 * an EMPTY `expectedFactIds` array. Mined from searches whose every injected
 * fact drew net-negative feedback (judge-confirmed) and from near-miss logs
 * whose candidates the judge all rejected. Excluded from recall/precision
 * metrics; tau calibration consumes them as the `negative` observation kind.
 */
export const FEEDBACK_NEGATIVE_EVAL_SLICE = 'feedback_negative';

/**
 * Marker-only rows recording that the negative miner's judge REJECTED a
 * candidate (some injected fact was relevant, so no negative pair exists for
 * the query). They store NO query text — only the `[queryHash ...]` tag in
 * sourceNote — and exist solely so each candidate is judged (decrypted +
 * paid LLM call) at most once. Never an observation: calibration reads an
 * explicit include-list without this slice, and evaluation reads must
 * exclude it alongside `feedback_negative`. The worker sweeps these rows on
 * the same source-log-anchored TTL as derived pairs.
 */
export const FEEDBACK_NEGATIVE_REJECTED_SLICE = 'feedback_negative_rejected';
