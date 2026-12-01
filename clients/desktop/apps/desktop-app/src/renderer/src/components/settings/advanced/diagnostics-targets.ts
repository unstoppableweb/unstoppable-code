/**
 * The `data-testid`s of controls on Settings › Advanced › Diagnostics. A
 * Settings scroll target (search, a deep link) naming one of them opens the
 * Diagnostics page first, so the control can be brought into view.
 */
export const DIAGNOSTICS_SCROLL_TARGETS: ReadonlySet<string> = new Set([
  'settings-memory-diagnostics',
  'settings-create-memory-report',
  'settings-git-executable-section',
  'settings-mcp-proxy-status',
  'settings-dependency-versions',
  'code-graph-generation-queue',
]);

/** The drill row on the Advanced tab that opens Diagnostics. */
export const DIAGNOSTICS_ROW_TEST_ID = 'settings-advanced-diagnostics';
