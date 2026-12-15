/**
 * The SSRF / local-access gate for a plugin clone URL that came from a
 * marketplace manifest, before it reaches `git clone`. Electron main's
 * in-process plugin writes and the daemon's `core.catalog.*` plugin writes
 * share one implementation, so the two paths accept and refuse the same
 * sources (CAN-9911): https only, no embedded credentials, no IPv6 literals,
 * public IPv4 literals only, dotted names only, and every resolved address
 * public (including IPv4 embedded by NAT64 or 6to4).
 *
 * `UnsafeExternalPluginUrlError` keeps its name here for main's callers; it
 * carries the `invalid_payload` portal failure code.
 */
export {
  assertSafeExternalPluginCloneUrl,
  UNRESOLVED_PLUGIN_HOST_MESSAGE,
  UnsafePluginCloneUrlError as UnsafeExternalPluginUrlError,
} from '@canopy/core-runtime/node/catalog/plugin-write-security';
