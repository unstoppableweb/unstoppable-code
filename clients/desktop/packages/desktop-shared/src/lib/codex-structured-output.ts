// The Codex strict-schema adapter lives in the execution engine (CAN-9909),
// where the core daemon's agent host runs Codex helpers too.
export {
  makeCodexStrictJsonSchema,
  normalizeCodexStructuredOutput,
} from '@canopy/execution-engine/lib/codex-structured-output';
