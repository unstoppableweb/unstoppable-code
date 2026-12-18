// Compatibility path: the checkpoint reader and writer live in core-runtime.
// Only the port-free audit gate is re-exported here; the reader and writer
// are reached through ./startup-stream-repair, which installs their ports.
export { shouldAuditTerminalStreamRecord } from '@canopy/core-runtime/node/agent/delegation-repair/startup-stream-repair-checkpoint';
