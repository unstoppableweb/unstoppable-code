export const VISUAL_PREVIEW_LIMITS = {
  maxConcurrent: 2,
  maxWaiters: 1,
  deadlineMs: 10_000,
  measureDeadlineMs: 3_000,
  minWidth: 240,
  maxWidth: 1_600,
  defaultWidth: 720,
  captureMaxHeight: 2_000,
  measureWidths: [360, 520, 720, 960],
  diagnostics: {
    console: 100,
    cspViolations: 50,
    blockedRequests: 50,
    chars: 512,
  },
} as const;

export const VISUAL_PREVIEW_BUDGETS = {
  codexResponseBytes: 60 * 1024,
  codexTextBytes: 12 * 1024,
  claudeImageBytes: 256 * 1024,
  acpImageBytes: 0,
} as const;
