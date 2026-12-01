// ---------------------------------------------------------------------------
// Repository-backed cloud projects: typed errors (REG-3021).
//
// The tables, error class and body reader now live in
// `@canopy/protocol/settings/cloud-repository-errors` so the shared GitHub
// repository client maps failures the same way. This module keeps the
// existing web import path working.
// ---------------------------------------------------------------------------

export * from '@canopy/protocol/settings/cloud-repository-errors';
