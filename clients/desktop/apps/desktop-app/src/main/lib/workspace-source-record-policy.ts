import { organizationProjectsAvailable } from '../local-only/hosted-features';

export function pipelineHookBindingsEnabled(): boolean {
  return organizationProjectsAvailable();
}
