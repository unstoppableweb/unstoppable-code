/**
 * Public twin of `registry.build.ts` (CAN-7961): the public source export
 * renames this file onto the entry. No hosted packages, tracing or headers.
 */
import type { BuildPorts } from '../lib/hosted-ports/build';

export const serverExternalPackages: BuildPorts['serverExternalPackages'] = [];

export const outputFileTracingIncludes: BuildPorts['outputFileTracingIncludes'] =
  {};

export const headerRules: BuildPorts['headerRules'] = [];
