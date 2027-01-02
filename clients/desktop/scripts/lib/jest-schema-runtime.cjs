const { default: Runtime } = require('jest-runtime');

const SCHEMA_MODULE =
  /[\\/]node_modules[\\/]zod[\\/]|[\\/]packages[\\/]protocol[\\/]src[\\/](?!(?:.*[\\/])?__(?:tests|fixtures|scratch)__[\\/])/;

const isObject = (value) =>
  (typeof value === 'object' && value !== null) || typeof value === 'function';

const LOOKUPS = ['resolveCjs', 'getCjsMockModule'];

function rememberLookups(resolution) {
  const remembered = [];
  const remember = () => {
    const answers = new Map();
    remembered.push(answers);
    return answers;
  };
  for (const method of LOOKUPS) {
    const lookUp = resolution[method].bind(resolution);
    const foundFrom = remember();
    resolution[method] = (from, moduleName) => {
      let found = foundFrom.get(from);
      if (found === undefined) foundFrom.set(from, (found = new Map()));
      let result = found.get(moduleName);
      if (result === undefined) {
        result = lookUp(from, moduleName);
        found.set(moduleName, result);
      }
      return result;
    };
  }
  const getModuleId = resolution.getCjsModuleId.bind(resolution);
  const idsFrom = remember();
  resolution.getCjsModuleId = (virtualMocks, from, moduleName) => {
    let ids = idsFrom.get(from);
    if (ids === undefined) idsFrom.set(from, (ids = new Map()));
    let id = ids.get(moduleName);
    if (id === undefined) {
      id = getModuleId(virtualMocks, from, moduleName);
      ids.set(moduleName, id);
    }
    return id;
  };
  const isCoreModule = resolution.isCoreModule.bind(resolution);
  const core = remember();
  resolution.isCoreModule = (name) => {
    let result = core.get(name);
    if (result === undefined) core.set(name, (result = isCoreModule(name)));
    return result;
  };
  return () => {
    for (const answers of remembered) answers.clear();
  };
}

module.exports = class SchemaRuntime extends Runtime {
  constructor(...args) {
    super(...args);
    if (
      [...LOOKUPS, 'getCjsModuleId', 'isCoreModule'].some(
        (method) => typeof this._resolution?.[method] !== 'function',
      ) ||
      !(this.registries?.moduleRegistry instanceof Map) ||
      typeof this.mockState?.markExplicitCjsMock !== 'function' ||
      typeof this._moduleMocker?.spyOn !== 'function'
    )
      throw new Error(
        'jest-runtime changed the internals this runtime uses; update scripts/lib/jest-schema-runtime.cjs.',
      );
    this._forgetLookups = rememberLookups(this._resolution);
    const markMock = this.mockState.markExplicitCjsMock.bind(this.mockState);
    this.mockState.markExplicitCjsMock = (from, moduleName) => {
      this._stopSharingIfSchemaMock(from, moduleName);
      markMock(from, moduleName);
    };
    for (const method of ['spyOn', 'replaceProperty']) {
      const replace = this._moduleMocker[method].bind(this._moduleMocker);
      this._moduleMocker[method] = (object, ...rest) => {
        this._stopSharingIfSchemaSpy(object);
        return replace(object, ...rest);
      };
    }
  }

  _loadedSchemas() {
    if (this._sharingStopped) return [];
    const schemas = [...this.registries.moduleRegistry].filter(
      ([path, module]) => module.loaded && SCHEMA_MODULE.test(path),
    );
    const spied = ([, module]) => this._spiedObjects?.has(module.exports);
    if (schemas.some(spied)) this._stopSharing();
    else for (const [, module] of schemas) this._recordShared(module);
    return this._sharingStopped ? [] : schemas;
  }

  _recordShared(module) {
    this._recordedModules ??= new WeakSet();
    this._sharedObjects ??= new WeakSet();
    if (this._recordedModules.has(module)) return;
    const values = Object.values(module.exports ?? {});
    const prototypes = values.map((value) => value?.prototype);
    for (const object of [module.exports, ...values, ...prototypes]) {
      if (!isObject(object)) continue;
      this._sharedObjects.add(object);
      if (this._spiedObjects?.has(object)) this._stopSharing();
    }
    this._recordedModules.add(module);
  }

  _share(schemas, registry) {
    for (const [path, module] of schemas) registry.set(path, module);
    this._untouched ??= new Map();
    this._untouched.set(registry, new Set(schemas.map(([path]) => path)));
  }

  resetModules() {
    const schemas = this._loadedSchemas();
    super.resetModules();
    this._untouched?.clear();
    if (schemas.length > 0)
      this._share(schemas, this.registries.moduleRegistry);
  }

  isolateModules(fn) {
    const schemas = this._loadedSchemas();
    super.isolateModules(() => {
      const registry = this.registries.isolation.cjs;
      this._share(schemas, registry);
      this._isolatedSchemas = schemas;
      try {
        fn();
      } finally {
        this._untouched.delete(registry);
        this._isolatedSchemas = undefined;
      }
    });
  }

  isolateModulesAsync(fn) {
    const schemas = this._loadedSchemas();
    return super.isolateModulesAsync(async () => {
      const registry = this.registries.isolation.cjs;
      this._share(schemas, registry);
      this._isolatedSchemas = schemas;
      try {
        await fn();
      } finally {
        this._untouched.delete(registry);
        this._isolatedSchemas = undefined;
      }
    });
  }

  teardown() {
    this._sharingStopped = true;
    super.teardown();
    this._forgetLookups();
  }

  requireModule(from, moduleName, options, isRequireActual) {
    this._noteRequire(from, moduleName);
    return super.requireModule(from, moduleName, options, isRequireActual);
  }

  _noteRequire(from, moduleName) {
    const registry = this.registries.getActiveCjsRegistry();
    const untouched = this._untouched?.get(registry);
    const fromSchema = SCHEMA_MODULE.test(from);
    if (!fromSchema && !untouched?.size) return;
    const path = this._schemaPath(from, moduleName);
    if (path === undefined) return;
    this._imports ??= new Map();
    if (fromSchema) {
      if (!this._imports.has(from)) this._imports.set(from, new Set());
      this._imports.get(from).add(path);
    }
    const pending = [path];
    while (untouched?.size && pending.length > 0) {
      const next = pending.pop();
      if (untouched.delete(next))
        pending.push(...(this._imports.get(next) ?? []));
    }
  }

  setMock(from, moduleName, mockFactory, options) {
    this._stopSharingIfSchemaMock(from, moduleName);
    return super.setMock(from, moduleName, mockFactory, options);
  }

  _stopSharingIfSchemaMock(from, moduleName) {
    if (this._sharingStopped) return;
    if (this._schemaPath(from, moduleName) !== undefined) this._stopSharing();
  }

  _stopSharingIfSchemaSpy(object) {
    if (this._sharingStopped && !this._isolatedSchemas) return;
    if (!isObject(object)) return;
    if (!('_zod' in object) && !this._sharedObjects?.has(object)) {
      this._spiedObjects ??= new WeakSet();
      this._spiedObjects.add(object);
      return;
    }
    if (this._isolatedSchemas?.length)
      throw new Error(
        'This schema module is shared with the modules outside jest.isolateModules(), so a spy on it would leak out. Mock it with jest.doMock() instead. See scripts/lib/jest-schema-runtime.cjs.',
      );
    this._stopSharing();
  }

  _stopSharing() {
    this._sharingStopped = true;
    for (const [registry, paths] of this._untouched ?? [])
      for (const path of paths) registry.delete(path);
    this._untouched?.clear();
  }

  _schemaPath(from, moduleName) {
    try {
      const path = this._resolution.resolveCjs(from, moduleName);
      return SCHEMA_MODULE.test(path) ? path : undefined;
    } catch {
      return /^(?:zod|@canopy\/protocol)(?:\/|$)/.test(moduleName)
        ? moduleName
        : undefined;
    }
  }
};
