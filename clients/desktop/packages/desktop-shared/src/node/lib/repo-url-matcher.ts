// CAN-9912: the matcher lives in @canopy/protocol so core-daemon reuses it
// for clone-destination probes; desktop callers keep this path.
export {
  normalizeRemoteUrl,
  remoteUrlsMatch,
} from '@canopy/protocol/repository-remote-url';
