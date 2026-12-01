// The subscription plan catalog now lives in `@canopy/protocol` so the desktop
// Usage page and the hosted web billing tables share one source of truth. This
// module is a thin re-export kept for back-compat with existing web importers.
export * from '@canopy/protocol/telemetry';
