import type {
  PaidSendRefusedGate,
  PaidSendSurface,
} from '@/lib/paid-send-telemetry';

/**
 * What the pre-send funding gate last decided for a cloud workspace's send,
 * so a 402 that still reaches the fallback can say whether the gate saw it
 * (`paid_send:send_refused`). Session memory only; never persisted.
 */
interface GateVerdict {
  readonly surface: PaidSendSurface;
  readonly gate: Exclude<PaidSendRefusedGate, 'skipped'>;
  readonly at: number;
}

/** A verdict older than this belongs to an earlier send. */
const VERDICT_TTL_MS = 60_000;

const verdicts = new Map<string, GateVerdict>();

function keyOf(workspaceLocalId: string | undefined): string {
  return workspaceLocalId ?? '';
}

/** Record that the gate let a send to `workspaceLocalId` through. */
export function noteSendFundingGateVerdict(
  workspaceLocalId: string | undefined,
  verdict: {
    readonly surface: PaidSendSurface;
    readonly gate: Exclude<PaidSendRefusedGate, 'skipped'>;
  },
  now: number = Date.now(),
): void {
  // Expired verdicts can never be taken, so they go here; the map stays small.
  for (const [key, entry] of verdicts)
    if (now - entry.at > VERDICT_TTL_MS) verdicts.delete(key);
  verdicts.set(keyOf(workspaceLocalId), { ...verdict, at: now });
}

/**
 * Whether a verdict the gate recorded can explain a refusal on `refused`. A
 * New Task refusal covers every send the New Task view gates (New Task, Try
 * it, the handoff); a follow-up refusal only a follow-up verdict, so a 402 on
 * a send the gate never saw is never counted as a gate leak.
 */
function explains(verdict: GateVerdict, refused: PaidSendSurface): boolean {
  return refused === 'follow_up'
    ? verdict.surface === 'follow_up'
    : verdict.surface !== 'follow_up';
}

/**
 * Take the gate's verdict for a refused send to `workspaceLocalId`, with the
 * surface the gate named; `skipped` with `fallback` when the gate never saw
 * it (a send it does not cover).
 */
export function takeSendFundingGateVerdict(
  workspaceLocalId: string | undefined,
  fallback: PaidSendSurface,
  now: number = Date.now(),
): { readonly surface: PaidSendSurface; readonly gate: PaidSendRefusedGate } {
  // A refusal whose workspace is not known yet (a create still settling)
  // takes the gate's most recent verdict for the same kind of send.
  const key =
    workspaceLocalId === undefined
      ? [...verdicts.entries()]
          .filter(([, entry]) => explains(entry, fallback))
          .sort((a, b) => b[1].at - a[1].at)[0]?.[0]
      : keyOf(workspaceLocalId);
  const found = key === undefined ? undefined : verdicts.get(key);
  const verdict =
    found !== undefined && explains(found, fallback) ? found : undefined;
  if (key !== undefined && verdict !== undefined) verdicts.delete(key);
  if (verdict === undefined || now - verdict.at > VERDICT_TTL_MS)
    return { surface: fallback, gate: 'skipped' };
  return { surface: verdict.surface, gate: verdict.gate };
}
