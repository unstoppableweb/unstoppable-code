import { organizationProjectsAvailable } from '../local-only/hosted-features';

/** Host policy; source recording observes it after admission in the manifest queue. */
export function pipelineHookBindingsEnabled(): boolean {
  return organizationProjectsAvailable();
}
