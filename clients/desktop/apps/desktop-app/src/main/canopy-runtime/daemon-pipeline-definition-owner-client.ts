/**
 * The definitions route's owner session, for main modules that load it on
 * first use (CAN-9910 O3a). Import it lazily from here, not the route: the
 * bundle builds a dynamically imported module's namespace eagerly, and the
 * route's re-exported constants aren't initialized yet when main starts.
 */
export { desktopDefinitionOwnerClient } from './daemon-pipeline-definition-route';
