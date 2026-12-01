/**
 * The browser telemetry product code records through (CAN-7961). The
 * deployment decides where it goes: the hosted client entry sends it to the
 * hosted monitoring, and the public twin drops it. See `BrowserTelemetry` for
 * which member to use.
 */
export { browserTelemetry } from '@/hosted/registry.client';
