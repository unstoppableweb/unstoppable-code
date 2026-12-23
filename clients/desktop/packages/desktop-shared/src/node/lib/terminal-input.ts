// CAN-6995: moved to core-runtime so core-daemon's terminal transcript import
// correlates and settles exactly as Electron main does.
export {
  correlateTerminalAgentMessage,
  observeTerminalInputDelivery,
  retainedTerminalAgentInput,
  retainedTerminalInput,
  settleTerminalAgentImports,
} from '@canopy/core-runtime/node/chat/state/lib/terminal-transcript-merge';
