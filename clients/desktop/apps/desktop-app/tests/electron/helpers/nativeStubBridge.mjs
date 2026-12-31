/**
 * Playwright E2E helpers for stubbing Electron's native `dialog` and
 * `Notification` surfaces in the Electron shell process (CAN-9874, U4).
 *
 * Electron owns native `dialog` and `Notification` in the shell process.
 * These helpers patch those live properties atomically via descriptor-aware
 * installation, record each invocation for assertion (preventing false
 * greens if a stub is bypassed), and restore original descriptors
 * idempotently (even under stacked/out-of-order restores or transient
 * restore failures) without clobbering newer stubs.
 */

const NATIVE_STUB_REGISTRY_KEY = 'canopy.e2e.nativeStubBridge.registry.v1';

let nextStubSequence = 1;

function nextStubId(kind) {
  const id = `${kind}:${nextStubSequence}`;
  nextStubSequence += 1;
  return id;
}

function assertElectronApp(electronApp, helperName) {
  if (!electronApp || typeof electronApp.evaluate !== 'function') {
    throw new TypeError(
      `${helperName} requires a Playwright ElectronApplication`,
    );
  }
}

function parseOptionalBoolean(value, fallback, helperName, optionName) {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') {
    throw new TypeError(`${helperName} \`${optionName}\` must be a boolean`);
  }
  return value;
}

function cloneDialogCall(entry) {
  return {
    ...entry,
    ...(entry.properties ? { properties: [...entry.properties] } : {}),
  };
}

/**
 * Shared implementation for `stubSaveDialog` and `stubOpenDialog`.
 *
 * @param {import('@playwright/test').ElectronApplication} electronApp
 * @param {'save' | 'open'} kind
 * @param {{
 *   filePath?: string;
 *   filePaths?: ReadonlyArray<string>;
 *   canceled?: boolean;
 *   once?: boolean;
 * }} options
 */
async function stubDialog(electronApp, kind, options) {
  const helperName = kind === 'save' ? 'stubSaveDialog' : 'stubOpenDialog';
  const methodName = kind === 'save' ? 'showSaveDialog' : 'showOpenDialog';
  assertElectronApp(electronApp, helperName);
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError(`${helperName} requires an options object`);
  }
  const canceled = parseOptionalBoolean(
    options.canceled,
    false,
    helperName,
    'canceled',
  );
  const once = parseOptionalBoolean(options.once, true, helperName, 'once');

  let filePath;
  let filePaths;
  if (kind === 'save') {
    filePath = options.filePath;
    if (!canceled && (typeof filePath !== 'string' || filePath.length === 0)) {
      throw new TypeError(
        'stubSaveDialog requires a non-empty string `filePath` unless `canceled: true`',
      );
    }
  } else {
    filePaths = canceled ? [] : options.filePaths;
    let validFilePaths = Array.isArray(filePaths);
    if (validFilePaths) {
      for (let i = 0; i < filePaths.length; i += 1) {
        if (
          !(i in filePaths) ||
          typeof filePaths[i] !== 'string' ||
          filePaths[i].length === 0
        ) {
          validFilePaths = false;
          break;
        }
      }
    }
    if (!validFilePaths) {
      throw new TypeError(
        'stubOpenDialog requires `filePaths` to be an array of non-empty strings unless `canceled: true`',
      );
    }
  }

  const stubId = nextStubId(`${kind}-dialog`);
  await electronApp.evaluate(
    ({ dialog }, config) => {
      const sym = Symbol.for(config.registryKey);
      let state = globalThis[sym];
      if (!state || typeof state !== 'object') {
        state = {
          entries: new Map(),
          stacks: new Map(),
        };
        globalThis[sym] = state;
      }

      const captureOriginal = (target, prop) => {
        const descriptor = Object.getOwnPropertyDescriptor(target, prop);
        return {
          hadOwn: descriptor !== undefined,
          descriptor,
        };
      };

      const applyPatch = (target, prop, value, label) => {
        const desc = Object.getOwnPropertyDescriptor(target, prop);
        if (desc) {
          if (desc.configurable) {
            Object.defineProperty(target, prop, {
              value,
              writable: true,
              enumerable: desc.enumerable,
              configurable: true,
            });
          } else if (desc.writable) {
            target[prop] = value;
          } else {
            throw new TypeError(
              `Cannot stub non-configurable, non-writable ${label}`,
            );
          }
        } else {
          Object.defineProperty(target, prop, {
            value,
            writable: true,
            enumerable: true,
            configurable: true,
          });
        }
        if (target[prop] !== value) {
          throw new TypeError(`Failed to install stub on ${label}`);
        }
      };

      const restoreOriginal = (target, prop, saved) => {
        if (saved?.hadOwn && saved.descriptor) {
          if (saved.descriptor.configurable) {
            Object.defineProperty(target, prop, saved.descriptor);
          } else if ('value' in saved.descriptor && saved.descriptor.writable) {
            target[prop] = saved.descriptor.value;
          } else {
            Object.defineProperty(target, prop, saved.descriptor);
          }
        } else if (!delete target[prop]) {
          throw new TypeError(`Failed to delete own property ${prop}`);
        }
      };

      const stackKey = `dialog.${config.methodName}`;
      let stack = state.stacks.get(stackKey);
      const createdStack = !stack;
      const capturedOriginal = !stack || stack.entries.length === 0;
      const savedOriginal = capturedOriginal
        ? captureOriginal(dialog, config.methodName)
        : undefined;
      if (!stack) {
        stack = { original: savedOriginal, entries: [] };
      } else if (capturedOriginal) {
        stack.original = savedOriginal;
      }

      const calls = [];
      let restored = false;

      const stub = async (...args) => {
        if (config.once) {
          restoreStub();
        }
        const hasParent = args.length >= 2 && args[0] != null;
        const rawOptions = args.length > 1 ? args[1] : args[0];
        const dialogOptions =
          rawOptions && typeof rawOptions === 'object' ? rawOptions : undefined;
        const record = {
          hasParent,
          defaultPath:
            typeof dialogOptions?.defaultPath === 'string'
              ? dialogOptions.defaultPath
              : undefined,
          title:
            typeof dialogOptions?.title === 'string'
              ? dialogOptions.title
              : undefined,
          buttonLabel:
            typeof dialogOptions?.buttonLabel === 'string'
              ? dialogOptions.buttonLabel
              : undefined,
          argCount: args.length,
        };
        if (config.kind === 'open') {
          record.properties = Array.isArray(dialogOptions?.properties)
            ? dialogOptions.properties.filter(
                (item) => typeof item === 'string',
              )
            : undefined;
        }
        calls.push(record);
        if (config.kind === 'save') {
          return config.canceled
            ? { canceled: true }
            : { canceled: false, filePath: config.filePath };
        }
        return config.canceled
          ? { canceled: true, filePaths: [] }
          : { canceled: false, filePaths: [...config.filePaths] };
      };

      const entry = { id: config.stubId, stub, calls, restore: () => {} };

      const restoreStub = () => {
        if (restored) return;
        const idx = stack.entries.indexOf(entry);
        const nextTop =
          idx === -1
            ? stack.entries[stack.entries.length - 1]
            : idx === stack.entries.length - 1
              ? stack.entries[idx - 1]
              : stack.entries[stack.entries.length - 1];
        if (dialog[config.methodName] === stub) {
          if (nextTop) {
            applyPatch(dialog, config.methodName, nextTop.stub, stackKey);
          } else {
            restoreOriginal(dialog, config.methodName, stack.original);
          }
        }
        restored = true;
        if (idx !== -1) {
          stack.entries.splice(idx, 1);
        }
        if (stack.entries.length === 0) {
          stack.original = undefined;
          state.stacks.delete(stackKey);
        }
      };
      entry.restore = restoreStub;

      try {
        applyPatch(dialog, config.methodName, stub, stackKey);
      } catch (error) {
        if (capturedOriginal) {
          stack.original = undefined;
        }
        if (createdStack && stack.entries.length === 0) {
          state.stacks.delete(stackKey);
        }
        throw error;
      }

      if (createdStack) {
        state.stacks.set(stackKey, stack);
      }
      stack.entries.push(entry);
      state.entries.set(config.stubId, entry);
    },
    {
      registryKey: NATIVE_STUB_REGISTRY_KEY,
      stubId,
      kind,
      methodName,
      filePath: kind === 'save' && !canceled ? filePath : undefined,
      filePaths: kind === 'open' ? [...filePaths] : undefined,
      canceled,
      once,
    },
  );

  let disposed = false;
  let finalCalls = null;
  let restorePromise = null;

  return {
    async calls() {
      if (restorePromise) {
        try {
          await restorePromise;
        } catch {
          // Restore rejected; fall through to live query while still active.
        }
      }
      if (disposed) {
        return finalCalls ? finalCalls.map(cloneDialogCall) : [];
      }
      const snapshot = await electronApp.evaluate(
        (_electron, config) => {
          const state = globalThis[Symbol.for(config.registryKey)];
          const entry = state?.entries?.get(config.stubId);
          return entry
            ? entry.calls.map((call) => ({
                ...call,
                ...(call.properties
                  ? { properties: [...call.properties] }
                  : {}),
              }))
            : [];
        },
        { registryKey: NATIVE_STUB_REGISTRY_KEY, stubId },
      );
      return snapshot.map(cloneDialogCall);
    },
    async restore() {
      if (disposed) return;
      if (restorePromise) {
        await restorePromise;
        return;
      }
      const pending = (async () => {
        const snapshot = await electronApp.evaluate(
          (_electron, config) => {
            const state = globalThis[Symbol.for(config.registryKey)];
            const entry = state?.entries?.get(config.stubId);
            if (!entry) return [];
            entry.restore();
            const captured = entry.calls.map((call) => ({
              ...call,
              ...(call.properties ? { properties: [...call.properties] } : {}),
            }));
            state.entries.delete(config.stubId);
            return captured;
          },
          { registryKey: NATIVE_STUB_REGISTRY_KEY, stubId },
        );
        finalCalls = snapshot.map(cloneDialogCall);
        disposed = true;
      })();
      restorePromise = pending;
      try {
        await pending;
      } finally {
        if (restorePromise === pending) {
          restorePromise = null;
        }
      }
    },
  };
}

/**
 * Stubs Electron's live `dialog.showSaveDialog` in the shell process.
 *
 * @param {import('@playwright/test').ElectronApplication} electronApp
 * @param {{ filePath?: string; canceled?: boolean; once?: boolean }} options
 * @returns {Promise<{
 *   calls(): Promise<Array<{
 *     hasParent: boolean;
 *     defaultPath?: string;
 *     title?: string;
 *     buttonLabel?: string;
 *     argCount: number;
 *   }>>;
 *   restore(): Promise<void>;
 * }>}
 */
export function stubSaveDialog(electronApp, options) {
  return stubDialog(electronApp, 'save', options);
}

/**
 * Stubs Electron's live `dialog.showOpenDialog` in the shell process.
 *
 * @param {import('@playwright/test').ElectronApplication} electronApp
 * @param {{ filePaths?: ReadonlyArray<string>; canceled?: boolean; once?: boolean }} options
 * @returns {Promise<{
 *   calls(): Promise<Array<{
 *     hasParent: boolean;
 *     defaultPath?: string;
 *     title?: string;
 *     buttonLabel?: string;
 *     properties?: string[];
 *     argCount: number;
 *   }>>;
 *   restore(): Promise<void>;
 * }>}
 */
export function stubOpenDialog(electronApp, options) {
  return stubDialog(electronApp, 'open', options);
}

/**
 * Stubs Electron's live `Notification.isSupported` and
 * `Notification.prototype.show` in the shell process so desktop notifications
 * are recorded instead of shown natively.
 *
 * @param {import('@playwright/test').ElectronApplication} electronApp
 * @param {{ supported?: boolean }} [options]
 * @returns {Promise<{
 *   notifications(): Promise<Array<{ title: unknown; body: unknown }>>;
 *   restore(): Promise<void>;
 * }>}
 */
export async function stubNotifications(electronApp, options = {}) {
  assertElectronApp(electronApp, 'stubNotifications');
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('stubNotifications options must be an object');
  }
  const supported = parseOptionalBoolean(
    options.supported,
    true,
    'stubNotifications',
    'supported',
  );

  const stubId = nextStubId('notifications');
  await electronApp.evaluate(
    ({ Notification }, config) => {
      const sym = Symbol.for(config.registryKey);
      let state = globalThis[sym];
      if (!state || typeof state !== 'object') {
        state = {
          entries: new Map(),
          stacks: new Map(),
        };
        globalThis[sym] = state;
      }

      const captureOriginal = (target, prop) => {
        const descriptor = Object.getOwnPropertyDescriptor(target, prop);
        return {
          hadOwn: descriptor !== undefined,
          descriptor,
        };
      };

      const applyPatch = (target, prop, value, label) => {
        const desc = Object.getOwnPropertyDescriptor(target, prop);
        if (desc) {
          if (desc.configurable) {
            Object.defineProperty(target, prop, {
              value,
              writable: true,
              enumerable: desc.enumerable,
              configurable: true,
            });
          } else if (desc.writable) {
            target[prop] = value;
          } else {
            throw new TypeError(
              `Cannot stub non-configurable, non-writable ${label}`,
            );
          }
        } else {
          Object.defineProperty(target, prop, {
            value,
            writable: true,
            enumerable: true,
            configurable: true,
          });
        }
        if (target[prop] !== value) {
          throw new TypeError(`Failed to install stub on ${label}`);
        }
      };

      const restoreOriginal = (target, prop, saved) => {
        if (saved?.hadOwn && saved.descriptor) {
          if (saved.descriptor.configurable) {
            Object.defineProperty(target, prop, saved.descriptor);
          } else if ('value' in saved.descriptor && saved.descriptor.writable) {
            target[prop] = saved.descriptor.value;
          } else {
            Object.defineProperty(target, prop, saved.descriptor);
          }
        } else if (!delete target[prop]) {
          throw new TypeError(`Failed to delete own property ${prop}`);
        }
      };

      const stackKey = 'Notification';
      let stack = state.stacks.get(stackKey);
      const createdStack = !stack;
      const capturedOriginals = !stack || stack.entries.length === 0;
      const prevTop =
        stack && stack.entries.length > 0
          ? stack.entries[stack.entries.length - 1]
          : undefined;
      const savedIsSupported = capturedOriginals
        ? captureOriginal(Notification, 'isSupported')
        : undefined;
      const savedShow = capturedOriginals
        ? captureOriginal(Notification.prototype, 'show')
        : undefined;
      if (!stack) {
        stack = {
          originalIsSupported: savedIsSupported,
          originalShow: savedShow,
          entries: [],
        };
      } else if (capturedOriginals) {
        stack.originalIsSupported = savedIsSupported;
        stack.originalShow = savedShow;
      }

      const recorded = [];
      let restored = false;

      const patchedIsSupported = () => config.supported;
      const patchedShow = function show() {
        recorded.push({
          title: this.title,
          body: this.body,
        });
      };

      const entry = {
        id: config.stubId,
        patchedIsSupported,
        patchedShow,
        calls: recorded,
        restore: () => {},
      };

      const restoreStub = () => {
        if (restored) return;
        const idx = stack.entries.indexOf(entry);
        const nextTop =
          idx === -1
            ? stack.entries[stack.entries.length - 1]
            : idx === stack.entries.length - 1
              ? stack.entries[idx - 1]
              : stack.entries[stack.entries.length - 1];
        if (Notification.isSupported === patchedIsSupported) {
          if (nextTop) {
            applyPatch(
              Notification,
              'isSupported',
              nextTop.patchedIsSupported,
              'Notification.isSupported',
            );
          } else {
            restoreOriginal(
              Notification,
              'isSupported',
              stack.originalIsSupported,
            );
          }
        }
        if (Notification.prototype.show === patchedShow) {
          if (nextTop) {
            applyPatch(
              Notification.prototype,
              'show',
              nextTop.patchedShow,
              'Notification.prototype.show',
            );
          } else {
            restoreOriginal(Notification.prototype, 'show', stack.originalShow);
          }
        }
        restored = true;
        if (idx !== -1) {
          stack.entries.splice(idx, 1);
        }
        if (stack.entries.length === 0) {
          stack.originalIsSupported = undefined;
          stack.originalShow = undefined;
          state.stacks.delete(stackKey);
        }
      };
      entry.restore = restoreStub;

      let installedIsSupported = false;
      try {
        applyPatch(
          Notification,
          'isSupported',
          patchedIsSupported,
          'Notification.isSupported',
        );
        installedIsSupported = true;
        applyPatch(
          Notification.prototype,
          'show',
          patchedShow,
          'Notification.prototype.show',
        );
      } catch (error) {
        if (installedIsSupported) {
          if (prevTop) {
            applyPatch(
              Notification,
              'isSupported',
              prevTop.patchedIsSupported,
              'Notification.isSupported',
            );
          } else {
            restoreOriginal(
              Notification,
              'isSupported',
              stack.originalIsSupported,
            );
          }
        }
        if (capturedOriginals) {
          stack.originalIsSupported = undefined;
          stack.originalShow = undefined;
        }
        if (createdStack && stack.entries.length === 0) {
          state.stacks.delete(stackKey);
        }
        throw error;
      }

      if (createdStack) {
        state.stacks.set(stackKey, stack);
      }
      stack.entries.push(entry);
      state.entries.set(config.stubId, entry);
    },
    {
      registryKey: NATIVE_STUB_REGISTRY_KEY,
      stubId,
      supported,
    },
  );

  let disposed = false;
  let finalNotifications = null;
  let restorePromise = null;

  return {
    async notifications() {
      if (restorePromise) {
        try {
          await restorePromise;
        } catch {
          // Restore rejected; fall through to live query while still active.
        }
      }
      if (disposed) {
        return finalNotifications
          ? finalNotifications.map((entry) => ({ ...entry }))
          : [];
      }
      const snapshot = await electronApp.evaluate(
        (_electron, config) => {
          const state = globalThis[Symbol.for(config.registryKey)];
          const entry = state?.entries?.get(config.stubId);
          return entry ? entry.calls.map((item) => ({ ...item })) : [];
        },
        { registryKey: NATIVE_STUB_REGISTRY_KEY, stubId },
      );
      return snapshot.map((entry) => ({ ...entry }));
    },
    async restore() {
      if (disposed) return;
      if (restorePromise) {
        await restorePromise;
        return;
      }
      const pending = (async () => {
        const snapshot = await electronApp.evaluate(
          (_electron, config) => {
            const state = globalThis[Symbol.for(config.registryKey)];
            const entry = state?.entries?.get(config.stubId);
            if (!entry) return [];
            entry.restore();
            const captured = entry.calls.map((item) => ({ ...item }));
            state.entries.delete(config.stubId);
            return captured;
          },
          { registryKey: NATIVE_STUB_REGISTRY_KEY, stubId },
        );
        finalNotifications = snapshot.map((entry) => ({ ...entry }));
        disposed = true;
      })();
      restorePromise = pending;
      try {
        await pending;
      } finally {
        if (restorePromise === pending) {
          restorePromise = null;
        }
      }
    },
  };
}
