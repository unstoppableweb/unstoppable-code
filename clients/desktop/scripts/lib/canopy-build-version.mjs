export function canopyBuildVersion(env, packageVersion) {
  return env.CANOPY_VERSION?.trim() || packageVersion;
}
