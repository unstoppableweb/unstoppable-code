// These bundles run outside Next, without React's `react-server` export
// condition, so `server-only` throws when a worker evaluates it. The cloud
// run supervisor, the routing backtest and the Slack workers alias the marker
// here, its intended no-op on a server. The marker's guard is for client bundles,
// which never load these workers.
export {};
