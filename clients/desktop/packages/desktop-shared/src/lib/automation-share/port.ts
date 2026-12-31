import type {
  IPCResult,
  PipelineData,
  PipelineInfo,
  PipelineLookupRequest,
  SharedPipelineDetail,
  SharedPipelineGetRequest,
} from '@canopy/execution-engine/types/pipeline';
import type { AutomationsApi, CanopyApi } from '../../types';

export interface PipelineReadPort {
  pipelines: {
    list(): Promise<IPCResult<PipelineInfo[]>>;
    get(request: PipelineLookupRequest): Promise<IPCResult<PipelineData>>;
    getShared(
      request: SharedPipelineGetRequest,
    ): Promise<IPCResult<SharedPipelineDetail>>;
    discoverProject(cwd: string): Promise<IPCResult<PipelineInfo[]>>;
  };
  api: Pick<
    CanopyApi,
    'getWorktreePath' | 'loadProjects' | 'getWorkspaceSettingsData'
  > & {
    automations: Pick<AutomationsApi, 'resolveSharedPipelineInstallPin'>;
  };
}

export type AfterReadPort<T extends unknown[]> = T extends [
  PipelineReadPort,
  ...infer Rest,
]
  ? Rest
  : never;
