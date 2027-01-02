import type {
  CodexPluginMaterializationPlugin,
  CodexPluginMaterializationResult,
  CodexPluginMaterializationSkill,
} from '@canopy/execution-engine/node/plugins/codex-plugin-materialization';

export type {
  CodexPluginMaterializationPlugin,
  CodexPluginMaterializationResult,
  CodexPluginMaterializationSkill,
  MaterializedCodexPlugin,
} from '@canopy/execution-engine/node/plugins/codex-plugin-materialization';

export type CodexPluginMaterializationRequest =
  | {
      type: 'materialize';
      requestId: string;
      nativeProjectionRoot: string;
      plugins: CodexPluginMaterializationPlugin[];
      skills: CodexPluginMaterializationSkill[];
    }
  | { type: 'shutdown' };

export type CodexPluginMaterializationResponse =
  | {
      type: 'result';
      requestId: string;
      result: CodexPluginMaterializationResult;
    }
  | { type: 'error'; requestId: string; message: string }
  | { type: 'shutdown-complete' };
