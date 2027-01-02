declare const __DEP_CLAUDE_CLI__: string;
declare const __DEP_CLAUDE_SDK__: string;
declare const __DEP_CODEX_CLI__: string;
declare const __DEP_GH_CLI__: string;
declare const __DEP_RTK_CLI__: string;
declare const __DEP_OCTOKIT__: string;
declare const __CANOPY_CURSOR_CLI__: {
  version: string;
  artifacts: Partial<
    Record<
      string,
      { url: string; sha256: string; archiveBytes: number; filesSha256: string }
    >
  >;
};
declare const __CANOPY_CLOUD_BASE_URL__: string;
declare const __CANOPY_RELEASE_FLAVOR__: string | undefined;
declare const __CANOPY_CLI_LINUX_ARM64_DEVELOPMENT__: boolean;

declare const __CANOPY_UD_OAUTH_ENV__: string;
declare const __CANOPY_MOCK_LLM_BASE_URL__: string | undefined;
declare const __CANOPY_LINEAR_API_BASE_URL__: string | undefined;
declare const __CANOPY_JIRA_API_BASE_URL__: string | undefined;
declare const __CANOPY_DEV_MCP_PROXY_PORT__: number | undefined;

declare const __CANOPY_LAUNCHDARKLY_DESKTOP_CLIENT_SIDE_ID__:
  | string
  | undefined;

declare const __CANOPY_E2E__: boolean;

declare const __CANOPY_LOCAL_ONLY__: boolean;

declare const __CANOPY_SELF_HOST__: boolean;

declare const __CANOPY_OLLAMA_ENABLED__: boolean;
declare const __CANOPY_OLLAMA_PLATFORM__: NodeJS.Platform;

declare namespace NodeJS {
  interface Process {
    defaultApp?: boolean;
    resourcesPath?: string;
  }
}
