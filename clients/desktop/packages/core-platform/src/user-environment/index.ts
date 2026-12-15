// CAN-9905 (CAN-5920 q-27): core-daemon resolves the user's PATH and login
// shell itself, for user-facing spawns only. The daemon's own env stays the
// system-only one supervision/child.ts builds.
export {
  CAPTURE_MAX_BYTES,
  LOGIN_SHELL_TIMEOUT_MS,
  loginShellCommand,
  parseLoginShellCapture,
  selectLoginShell,
  type LoginShellCapture,
} from './capture';
export {
  isDeniedChildKey,
  userChildEnvironment,
  type UserChildEnvironmentRequest,
} from './child-environment';
export {
  createHostUserEnvironmentIo,
  writeUserEnvironmentDiagnostic,
} from './host';
export {
  MCP_PROBE_LOOKUP_MS,
  MCP_PROBE_READY_MS,
  userEnvironmentHint,
  userEnvironmentMcpProbe,
  type McpProbeFileSystem,
  type McpProbeUserEnvironmentPort,
} from './mcp-probe';
export {
  MAX_PATH_ENTRIES,
  MAX_PATH_LENGTH,
  normalizeSearchPath,
  POSIX_SYSTEM_PATH,
} from './normalize';
export {
  composeWindowsPath,
  expandWindowsVariables,
  parseRegQuery,
  type RegistryValue,
} from './registry';
export {
  createUserEnvironmentResolver,
  USER_ENVIRONMENT_FORCED_INTERVAL_MS,
  USER_ENVIRONMENT_READY_CAP_MS,
  USER_ENVIRONMENT_TTL_MS,
} from './resolver';
export type {
  UserAccount,
  UserEnvironment,
  UserEnvironmentDiagnostic,
  UserEnvironmentIo,
  UserEnvironmentPort,
  UserEnvironmentReason,
  UserEnvironmentRunRequest,
  UserEnvironmentRunResult,
  UserEnvironmentStatus,
  UserLocale,
} from './types';
