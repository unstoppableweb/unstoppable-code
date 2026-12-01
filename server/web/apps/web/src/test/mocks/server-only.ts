// Jest executes server modules without React's `react-server` export condition.
// Keep the production `server-only` marker while replacing it with its intended
// no-op behavior in the Node test environment.
export {};
