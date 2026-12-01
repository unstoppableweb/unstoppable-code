import { MEMORY_CONSTANTS } from '@canopy/memory-engine';

export type CalibrationKind = 'positive' | 'mined' | 'negative';

export interface CalibrationCandidate {
  factId: string;
  score: number | null;
}

export interface CalibrationObservation {
  query: string;
  kind: CalibrationKind;
  expectedFactIds: string[];
  /**
   * Retrieval candidates in production injection order, each carrying the
   * score of the family being calibrated (rerankScore for tauRerank,
   * vectorCosine for tauCosine; null when the candidate has no such score).
   */
  candidates: CalibrationCandidate[];
}

export interface SweepPoint {
  tau: number;
  opened: number;
  precision: number;
  silence: number;
}

interface GateDecision {
  opened: boolean;
  injectedFactIds: string[];
}

// Mirrors searchMemory's selection: every fact must individually clear tau on
// its own score (candidates without a score in the calibrated family are never
// eligible), the gate opens only when the top score also clears tau, and at
// most MAX_INJECTED_FACTS eligible facts are injected.
function decideGate(
  observation: CalibrationObservation,
  tau: number,
): GateDecision {
  const eligible = observation.candidates.filter(
    (candidate) => candidate.score !== null && candidate.score >= tau,
  );
  const gateScore = observation.candidates.reduce<number | null>(
    (max, candidate) => {
      if (candidate.score === null) return max;
      return max === null ? candidate.score : Math.max(max, candidate.score);
    },
    null,
  );
  const opened = eligible.length > 0 && gateScore !== null && gateScore >= tau;
  return {
    opened,
    injectedFactIds: opened
      ? eligible
          .slice(0, MEMORY_CONSTANTS.MAX_INJECTED_FACTS)
          .map((candidate) => candidate.factId)
      : [],
  };
}

export function sweepCalibration(
  observations: CalibrationObservation[],
): SweepPoint[] {
  return Array.from({ length: 91 }, (_, index) => (index + 5) / 100).map(
    (tau) => {
      const decisions = observations.map((item) => ({
        item,
        decision: decideGate(item, tau),
      }));
      const opened = decisions.filter(({ decision }) => decision.opened);
      // Precision over the FULL injected set, not just the top fact:
      // production injects up to MAX_INJECTED_FACTS per opened gate, so a tau
      // that puts one expected fact first while dragging in marginal fillers
      // must score worse than one that injects only expected facts. Each
      // opened query contributes the expected fraction of its injection;
      // an opened negative (empty expected set) contributes 0.
      const usefulness = opened.reduce((sum, { item, decision }) => {
        const expected = decision.injectedFactIds.filter((factId) =>
          item.expectedFactIds.includes(factId),
        ).length;
        return sum + expected / decision.injectedFactIds.length;
      }, 0);
      const negatives = decisions.filter(
        ({ item }) => item.kind === 'negative',
      );
      const silentNegatives = negatives.filter(
        ({ decision }) => !decision.opened,
      ).length;
      return {
        tau,
        opened: opened.length,
        precision: opened.length === 0 ? 0 : usefulness / opened.length,
        silence:
          negatives.length === 0 ? 0 : silentNegatives / negatives.length,
      };
    },
  );
}

function buildTauGrid(
  fromHundredths: number,
  toHundredths: number,
): readonly number[] {
  return Array.from(
    { length: toHundredths - fromHundredths + 1 },
    (_unused, index) => (fromHundredths + index) / 100,
  );
}

/** Rerank-score tau grid: 0.30 → 0.60, step 0.01. */
export const RERANK_TAU_GRID: readonly number[] = buildTauGrid(30, 60);
/** Vector-cosine tau grid: 0.40 → 0.75, step 0.01. */
export const COSINE_TAU_GRID: readonly number[] = buildTauGrid(40, 75);

export interface CalibrationTauOptions {
  /** Minimum opened-gate count a qualifying point must carry. Default 10. */
  minOpened?: number;
  /** Inclusive lower bound of the acceptable tau window. Default 0.3. */
  minTau?: number;
  /** Inclusive upper bound of the acceptable tau window. Default 0.6. */
  maxTau?: number;
}

export interface CalibrationTauSelection {
  tau: number | null;
  reason: string;
}

const PRECISION_FLOOR = 0.9;
const SILENCE_FLOOR = 0.95;

function formatTau(value: number): string {
  return value.toFixed(2);
}

/**
 * Phase 0 feasibility guard (CAN-1968): the smallest tau meeting the existing
 * precision/silence floors is selected only when it is also statistically and
 * operationally plausible — enough opened gates behind the estimate and a tau
 * inside the sane operating window. Yesterday's failure mode was a curve whose
 * only qualifying points opened on 3 queries: the old selector shipped
 * tau=0.86 off pure noise. Infeasible curves now return a null tau plus a
 * reason naming the constraint that was unsatisfiable at the best candidate
 * point, so the calibrate script reports instead of silently persisting.
 */
export function selectCalibrationTau(
  curve: SweepPoint[],
  options?: CalibrationTauOptions,
): CalibrationTauSelection {
  const minOpened = options?.minOpened ?? 10;
  const minTau = options?.minTau ?? 0.3;
  const maxTau = options?.maxTau ?? 0.6;

  const quality = curve.filter(
    (point) =>
      point.precision >= PRECISION_FLOOR && point.silence >= SILENCE_FLOOR,
  );
  const selected = quality.find(
    (point) =>
      point.opened >= minOpened && point.tau >= minTau && point.tau <= maxTau,
  );
  if (selected !== undefined) {
    return {
      tau: selected.tau,
      reason: `feasible: precision ${selected.precision.toFixed(2)}, silence ${selected.silence.toFixed(2)}, opened ${selected.opened} at tau ${formatTau(selected.tau)}`,
    };
  }

  if (quality.length > 0) {
    // Precision/silence are satisfiable somewhere; name whichever of the two
    // added constraints blocked every qualifying point, starting with sample
    // size because a low-opened tau is untrustworthy wherever it sits.
    const openedOk = quality.filter((point) => point.opened >= minOpened);
    if (openedOk.length === 0) {
      const best = quality.reduce((max, point) =>
        point.opened > max.opened ? point : max,
      );
      return {
        tau: null,
        reason: `infeasible: opened never reaches ${minOpened} at any qualifying tau (max ${best.opened} @ ${formatTau(best.tau)})`,
      };
    }
    const first = openedOk[0];
    if (first === undefined) {
      return { tau: null, reason: 'infeasible: empty calibration curve' };
    }
    return {
      tau: null,
      reason: `infeasible: qualifying tau ${formatTau(first.tau)} outside [${formatTau(minTau)}, ${formatTau(maxTau)}]`,
    };
  }

  // No point satisfies precision AND silence. Diagnose over the usable range
  // (tau <= maxTau): silence first, then precision at the best silent point.
  const usable = curve.filter((point) => point.tau <= maxTau);
  if (usable.length === 0) {
    return { tau: null, reason: 'infeasible: empty calibration curve' };
  }
  const silent = usable.filter((point) => point.silence >= SILENCE_FLOOR);
  if (silent.length === 0) {
    const best = usable.reduce((max, point) =>
      point.silence > max.silence ? point : max,
    );
    return {
      tau: null,
      reason: `infeasible: silence never reaches ${SILENCE_FLOOR.toFixed(2)} below tau ${formatTau(maxTau)} (max ${best.silence.toFixed(2)} @ ${formatTau(best.tau)})`,
    };
  }
  const best = silent.reduce((max, point) =>
    point.precision > max.precision ? point : max,
  );
  return {
    tau: null,
    reason: `infeasible: precision never reaches ${PRECISION_FLOOR.toFixed(2)} below tau ${formatTau(maxTau)} (max ${best.precision.toFixed(2)} @ ${formatTau(best.tau)})`,
  };
}
