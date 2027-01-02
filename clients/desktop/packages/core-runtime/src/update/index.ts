export {
  TARGETED_UPDATE_REFUSAL,
  UPDATE_CHANNEL_FOR_FLAVOR,
  createCoreUpdateHandlers,
  type CoreUpdateHandlerOptions,
  type CoreUpdateHandlers,
  type CoreUpdateRemotePolicy,
} from './handlers';
export type {
  CoreUpdateHost,
  DesktopReleaseFlavor,
  DesktopFailedUpdateAttempt,
  DesktopUpdateAttempt,
  DesktopUpdateBlockers,
  DesktopUpdatePhase,
  DesktopUpdateSnapshot,
  DesktopUpdateSupport,
} from './ports';
