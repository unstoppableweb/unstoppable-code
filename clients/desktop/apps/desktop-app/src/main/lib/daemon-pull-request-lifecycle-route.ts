// Compatibility entry point; the lifecycle route shares the PR-write module.
export {
  createDaemonPullRequestLifecycleWriteRoute,
  registerDaemonPullRequestLifecycleWriteRoute,
  writePullRequestLifecycleOnDaemon,
  type DaemonPullRequestLifecycleWriteRoute,
  type DaemonPullRequestLifecycleWriteRouteOptions,
  type DaemonPullRequestWriteClient,
} from './daemon-pull-request-write-route';
