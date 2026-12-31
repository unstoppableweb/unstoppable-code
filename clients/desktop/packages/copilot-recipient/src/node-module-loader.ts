import { createRequire } from 'node:module';

type ModuleExportName = string | number | symbol;

interface LoadRequiredNodeModuleExportOptionsBase {
  moduleId: string;
  exportName: ModuleExportName;
  requireFrom: string;
}

interface LoadValidatedNodeModuleExportOptions<
  T,
> extends LoadRequiredNodeModuleExportOptionsBase {
  validate: (value: unknown) => value is T;
}

interface LoadUnvalidatedNodeModuleExportOptions extends LoadRequiredNodeModuleExportOptionsBase {
  validate?: undefined;
}

interface LoadRequiredNodeModuleOptionsBase {
  moduleId: string;
  requireFrom: string;
}

interface LoadValidatedNodeModuleOptions<
  T,
> extends LoadRequiredNodeModuleOptionsBase {
  validate: (value: unknown) => value is T;
}

interface LoadUnvalidatedNodeModuleOptions extends LoadRequiredNodeModuleOptionsBase {
  validate?: undefined;
}

function hasModuleExport(
  value: unknown,
  exportName: ModuleExportName,
): value is Record<ModuleExportName, unknown> {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    Object.prototype.hasOwnProperty.call(value, exportName)
  );
}

export function loadRequiredNodeModuleExport<T>(
  options: LoadValidatedNodeModuleExportOptions<T>,
): T;
export function loadRequiredNodeModuleExport(
  options: LoadUnvalidatedNodeModuleExportOptions,
): unknown;
export function loadRequiredNodeModuleExport<T>({
  moduleId,
  exportName,
  requireFrom,
  validate,
}:
  | LoadValidatedNodeModuleExportOptions<T>
  | LoadUnvalidatedNodeModuleExportOptions): unknown {
  const moduleExports = loadRequiredNodeModule({
    moduleId,
    requireFrom,
  });
  if (!hasModuleExport(moduleExports, exportName)) {
    throw new Error(`${moduleId} did not export ${String(exportName)}`);
  }

  const value = moduleExports[exportName];

  if (validate && !validate(value)) {
    throw new Error(`${moduleId} did not export ${String(exportName)}`);
  }

  return value;
}

export function loadRequiredNodeModule<T>(
  options: LoadValidatedNodeModuleOptions<T>,
): T;
export function loadRequiredNodeModule(
  options: LoadUnvalidatedNodeModuleOptions,
): unknown;
export function loadRequiredNodeModule<T>({
  moduleId,
  requireFrom,
  validate,
}:
  | LoadValidatedNodeModuleOptions<T>
  | LoadUnvalidatedNodeModuleOptions): unknown {
  const nodeRequire = createRequire(requireFrom);
  const moduleExports: unknown = nodeRequire(moduleId);

  if (validate && !validate(moduleExports)) {
    throw new Error(`${moduleId} did not load with the expected shape`);
  }

  return moduleExports;
}
