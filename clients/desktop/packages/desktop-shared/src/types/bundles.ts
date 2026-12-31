// ---------------------------------------------------------------------------
// Deprecated Bundle aliases.
//
// "Bundles" have been renamed to "Collections" in shared types. This file
// keeps the old type names alive as straight aliases so legacy consumers
// continue to compile while they migrate to `./collections.ts`.
//
// The data-shape aliases (`BundleSkillRef`, `BundleConfig`, …) are full
// structural re-exports of the new Collection types. `BundleConfigFile` is
// the v1 file envelope main still reads from legacy `bundles/<id>.json`
// files. The `window.bundles` bridge and its `bundles:*` channels were
// retired in Remote Control protocol 34 (CAN-8398).
// ---------------------------------------------------------------------------

import type {
  CollectionConfig,
  CollectionMcpRef,
  CollectionPluginRef,
  CollectionSkillRef,
} from './collections';

/** @deprecated Use {@link CollectionSkillRef}. */
export type BundleSkillRef = CollectionSkillRef;

/** @deprecated Use {@link CollectionPluginRef}. */
export type BundlePluginRef = CollectionPluginRef;

/** @deprecated Use {@link CollectionMcpRef}. */
export type BundleMcpRef = CollectionMcpRef;

/** @deprecated Use {@link CollectionConfig}. */
export type BundleConfig = CollectionConfig;

/**
 * @deprecated Use {@link CollectionConfigFile}. The legacy v1 envelope uses
 * `bundle` as the inner record key; the new v2 envelope uses `collection`.
 */
export interface BundleConfigFile {
  version: 1;
  bundle: BundleConfig;
}
