// Moved to core-runtime so core-daemon, the catalog's desktop writer, can
// compose it (CAN-9909); the desktop CLI and main keep this path.
export * from '@canopy/core-runtime/node/model-gateway-catalog/store';
