// A narrow entry so app shells can mount Customize's filter state (CAN-6809)
// without loading the whole capability barrel at startup.
export {
  CustomizeDiscoveryProvider,
  useCustomizeDiscoveryEnabled,
  useCustomizeDiscoveryFilters,
  useResetCustomizeDiscovery,
} from './capability/CustomizeDiscoveryProvider';
