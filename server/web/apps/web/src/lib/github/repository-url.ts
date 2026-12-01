// ---------------------------------------------------------------------------
// GitHub repository URL parsing and identity grammars (REG-3021).
//
// The grammars now live in `@canopy/protocol/settings/github-repository-url`
// so the shared repository listing contract validates the same way. This
// module keeps the existing web import path working.
// ---------------------------------------------------------------------------

export * from '@canopy/protocol/settings/github-repository-url';
