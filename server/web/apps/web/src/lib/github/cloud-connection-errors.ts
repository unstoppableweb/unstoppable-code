// ---------------------------------------------------------------------------
// "GitHub for cloud" typed errors (REG-3020).
//
// The table now lives in `@canopy/protocol/settings/github-cloud-errors` so
// the shared GitHub settings UI, desktop, and the web routes share one
// definition. This module keeps the existing web import path working.
// ---------------------------------------------------------------------------

export * from '@canopy/protocol/settings/github-cloud-errors';
