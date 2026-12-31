// Compatibility path for callers of the hook binding helpers. Their sole
// production consumer owns the implementation so main retains one module.
export {
  bindHookExecutionContexts,
  chatHookActionOverlayKey,
} from './settings';
