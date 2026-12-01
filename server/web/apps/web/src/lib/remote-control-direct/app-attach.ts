// ---------------------------------------------------------------------------
// What the app-wide direct Remote Control attach loads on demand (CAN-5986).
//
// `DirectRemoteControlProvider` is mounted on every signed-in page, so it
// imports this module with `import()` after first paint instead of shipping
// the connection owner's code in every page's first-load JavaScript.
// ---------------------------------------------------------------------------

export {
  connectDirectRemoteControl,
  detachDirectRemoteControl,
  getDirectRemoteControlClient,
  subscribeDirectRemoteControlClient,
} from './connect-direct';
export { directFailureCodeOf } from './direct-failure-code';
