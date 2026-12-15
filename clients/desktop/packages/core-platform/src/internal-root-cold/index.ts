// Native cold-process observation for the internal-root migration. Only the
// migration's native-cold proof uses it, so it is a subpath export rather
// than part of the package root: the Electron main bundle never loads it.
export {
  observeLinuxColdProcess,
  observeLinuxColdProcesses,
  LinuxColdInspectionError,
  type LinuxColdIO,
} from './linux';
export {
  WindowsColdInspectionError,
  observeWindowsColdProcess,
  observeWindowsColdProcesses,
  parseWindowsColdObservation,
} from './windows';
export type { LinuxColdCensusOptions } from './linux-membership';
export { createLinuxColdPathMapper } from './linux-mounts';
export type { NativeColdProcess } from './types';
