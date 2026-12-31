import type {
  CloudModelChoice,
  CloudModelPreflightResult,
} from '@canopy/protocol/canopy-core';

export interface PipelineRunLocationRequest {
  targetId?: string;
  cloudModelChoices?: {
    definitionHash: string;
    policyFingerprint: string;
    choices: CloudModelChoice[];
  };
  cloudIdempotencyKey?: string;
  cloudCheckoutConfirmed?: CloudPipelineRunCheckoutConfirmation;
  cloudRepoId?: string;
}

export interface CloudPipelineRunCheckoutState {
  repository: string;
  branch: string;
  headSha: string;
  published: boolean;
  unpushedCommits: number;
  uncommittedChanges: boolean;
}

export interface CloudPipelineRunCheckoutConfirmation {
  repository: string;
  branch: string;
  headSha: string;
}

export type CloudPipelineRunRefusalCode =
  | 'cloud_unavailable'
  | 'cloud_target_unavailable'
  | 'cloud_destination_unavailable'
  | 'cloud_worktree_preparing'
  | 'cloud_source_unavailable'
  | 'cloud_owner_required'
  | 'cloud_run_refused'
  | 'cloud_start_uncertain';

export interface CloudPipelineRunStarted {
  operationId: string;
  admission: 'waiting' | 'admitted' | 'released';
  statusReason: string | null;
  replayed: boolean;
}

export type CloudPipelineRunStartResult =
  | { success: true; cloudRun: CloudPipelineRunStarted }
  | {
      success: false;
      error: string;
      errorCode: 'cloud_models_unconfirmed';
      cloudModels: CloudModelPreflightResult;
    }
  | {
      success: false;
      error: string;
      errorCode: 'cloud_checkout_unconfirmed';
      checkout: CloudPipelineRunCheckoutState;
    }
  | { success: false; error: string; errorCode: CloudPipelineRunRefusalCode };

export interface PipelineCloudRunsAvailability {
  pipelineCloudRuns: boolean;
}
