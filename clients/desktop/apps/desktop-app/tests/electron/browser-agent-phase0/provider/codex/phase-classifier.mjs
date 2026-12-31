import { isGenerationRecord } from './request-breakdown.mjs';

export function classifyRecords(
  records,
  { completionSeq = null, singlePhase } = {},
) {
  const phases = new Map();
  let seenGeneration = false;
  for (const record of [...records].sort((a, b) => a.seq - b.seq)) {
    if (singlePhase) {
      phases.set(record.seq, singlePhase);
      continue;
    }
    if (completionSeq !== null && record.seq > completionSeq) {
      phases.set(record.seq, 'completion');
      continue;
    }
    if (isGenerationRecord(record)) {
      phases.set(
        record.seq,
        seenGeneration ? 'after-tools' : 'before-inference',
      );
      seenGeneration = true;
    } else {
      phases.set(
        record.seq,
        seenGeneration ? 'after-tools' : 'before-inference',
      );
    }
  }
  return phases;
}

const ORDER = ['fail', 'blocked', 'unobserved', 'measured', 'pass'];

export function aggregateStatuses(statuses) {
  if (statuses.length === 0) return 'unobserved';
  for (const status of ORDER) if (statuses.includes(status)) return status;
  return statuses[0];
}

export function evaluateAcrossWindows(windows, phase, evaluate) {
  const perWindow = [];
  for (const window of windows) {
    const inPhase = window.snapshot.records.filter(
      (record) => window.phases.get(record.seq) === phase,
    );
    if (inPhase.length === 0) {
      perWindow.push({
        window: window.label,
        status: 'skipped',
        detail: 'no records in this phase',
      });
      continue;
    }
    const result = evaluate(
      window.snapshot,
      (record) => window.phases.get(record.seq) === phase,
    );
    perWindow.push({
      window: window.label,
      records: inPhase.length,
      status: result.status,
      detail: result.detail,
      hits: result.hits.map((hit) => ({
        seq: hit.seq,
        locations: hit.locations,
        prompt: hit.prompt,
      })),
    });
  }
  const searched = perWindow.filter((entry) => entry.status !== 'skipped');
  return {
    status:
      searched.length === 0
        ? 'unobserved'
        : aggregateStatuses(searched.map((entry) => entry.status)),
    perWindow,
  };
}
