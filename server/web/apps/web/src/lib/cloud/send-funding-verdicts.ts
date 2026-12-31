import type {
  PaidSendRefusedGate,
  PaidSendSurface,
} from '@/lib/paid-send-telemetry';

interface GateVerdict {
  readonly surface: PaidSendSurface;
  readonly gate: Exclude<PaidSendRefusedGate, 'skipped'>;
  readonly at: number;
}

const VERDICT_TTL_MS = 60_000;

const verdicts = new Map<string, GateVerdict>();

function keyOf(workspaceLocalId: string | undefined): string {
  return workspaceLocalId ?? '';
}

export function noteSendFundingGateVerdict(
  workspaceLocalId: string | undefined,
  verdict: {
    readonly surface: PaidSendSurface;
    readonly gate: Exclude<PaidSendRefusedGate, 'skipped'>;
  },
  now: number = Date.now(),
): void {
  for (const [key, entry] of verdicts)
    if (now - entry.at > VERDICT_TTL_MS) verdicts.delete(key);
  verdicts.set(keyOf(workspaceLocalId), { ...verdict, at: now });
}

function explains(verdict: GateVerdict, refused: PaidSendSurface): boolean {
  return refused === 'follow_up'
    ? verdict.surface === 'follow_up'
    : verdict.surface !== 'follow_up';
}

export function takeSendFundingGateVerdict(
  workspaceLocalId: string | undefined,
  fallback: PaidSendSurface,
  now: number = Date.now(),
): { readonly surface: PaidSendSurface; readonly gate: PaidSendRefusedGate } {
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
