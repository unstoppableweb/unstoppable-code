// The trusted Node helper environment and launcher-stub scrub live in
// core-runtime, so core-daemon stages the same stubs (CAN-9909 B3a).
export {
  cleanTrustedNodeEnvironment,
  quoteTrustedNodePosixArg,
  TRUSTED_NODE_POSIX_SCRUB,
  TRUSTED_NODE_WINDOWS_SCRUB,
} from '@canopy/core-runtime/node/trusted-node-environment';
