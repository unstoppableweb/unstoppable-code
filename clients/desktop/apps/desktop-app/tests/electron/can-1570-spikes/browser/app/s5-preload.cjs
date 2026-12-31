'use strict';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { contextBridge } = require('electron');

try {
  const result = contextBridge.executeInMainWorld({
    func: () => {
      const calls = Array.isArray(globalThis.__can1570ExecuteInMainWorldCalls)
        ? globalThis.__can1570ExecuteInMainWorldCalls
        : [];

      Object.defineProperty(globalThis, '__can1570ExecuteInMainWorldCalls', {
        configurable: true,
        value: calls,
      });
      Object.defineProperty(globalThis, 'print', {
        configurable: true,
        writable: true,
        value: function can1570PrintProbe() {
          calls.push({
            href: String(location.href),
            isTop: window === window.top,
            at: Date.now(),
          });
        },
      });
      Object.defineProperty(
        globalThis,
        '__can1570ExecuteInMainWorldInstalled',
        {
          configurable: true,
          value: true,
        },
      );

      return true;
    },
  });

  if (result && typeof result.catch === 'function') result.catch(() => {});
} catch {}
