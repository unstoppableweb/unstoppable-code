export const rendererPreloadHosts = new WeakMap();
export const rendererPreloadEvidence = new WeakMap();

function registerFramePreload({ app, session }, filePath, rendererUrl) {
  const evidence = (globalThis.__CANOPY_RENDERER_PRELOAD_STEPS__ = {
    electron: process.versions.electron,
    chromium: process.versions.chrome,
    registration: {},
    windows: {},
  });
  app.once('ready', () => {
    const registration = evidence.registration;
    registration.enteredAtMs = performance.now();
    try {
      registration.preloadId = session.defaultSession.registerPreloadScript({
        type: 'frame',
        filePath,
      });
    } catch (error) {
      registration.error = String(error);
    } finally {
      registration.returnedAtMs = performance.now();
    }
  });
  const entry = new URL(rendererUrl);
  app.on('web-contents-created', (_event, contents) => {
    if (Object.keys(evidence.windows).length >= 16) return;
    const isEntry = (href) => {
      if (!URL.canParse(href)) return false;
      const url = new URL(href);
      return (
        url.protocol === entry.protocol &&
        url.host === entry.host &&
        url.pathname === entry.pathname
      );
    };
    const window = (evidence.windows[contents.id] = {
      type: contents.getType(),
      createdAtMs: performance.now(),
    });
    contents.on('did-start-navigation', ({ isMainFrame, url }) => {
      if (isMainFrame && isEntry(url))
        window.navigationStartedAtMs ??= performance.now();
    });
    contents.on('dom-ready', () => {
      if (isEntry(contents.getURL())) window.domReadyAtMs ??= performance.now();
    });
  });
}

export function rendererPreloadSnapshot() {
  const state = window.__CANOPY_DESKTOP_PERF__;
  return {
    stateExists: Boolean(state),
    longTaskObserverAvailable: state?.longTaskObserverAvailable ?? false,
    observerRegisteredAt: state?.observerRegisteredAt ?? null,
    domContentLoadedEventStart:
      performance.getEntriesByType('navigation')[0]
        ?.domContentLoadedEventStart ?? null,
    timeOrigin: state?.timeOrigin ?? performance.timeOrigin,
    pageTrace:
      window.__CANOPY_PRELOAD_BRIDGE_ERROR__ ??
      window.__CANOPY_PRELOAD_TRACE__ ??
      null,
    bridgeSync: window.__CANOPY_PRELOAD_BRIDGE_SYNC__ === true,
  };
}

export function stageRendererPreload(rendererUrl, collector) {
  const { protocol, host, pathname, href } = new URL(rendererUrl);
  return `'use strict';
const electron = require('electron');
if (process.type === 'browser') {
  (${registerFramePreload})(electron, __filename, ${JSON.stringify(rendererUrl)});
} else if (process.isMainFrame) {
  const { contextBridge, webFrame } = electron;
  const expected = ${JSON.stringify({ protocol, host, pathname, href })};
  const trace = { ran: true, frameToken: webFrame.frameToken, pid: process.pid, href: location.href,
    expected: expected.href, preloadEnteredAtMs: performance.now(),
    skipped: ['protocol', 'host', 'pathname'].find((key) => location[key] !== expected[key]) ?? null,
    bridgeResult: null };
  try {
    if (typeof contextBridge.executeInMainWorld !== 'function')
      throw new Error('contextBridge.executeInMainWorld is unavailable');
    const sync = contextBridge.executeInMainWorld({ args: [trace], func: (trace) => {
      window.__CANOPY_PRELOAD_TRACE__ = trace;
      try {
        if (!trace.skipped && window === window.top && document.readyState === 'loading') {
          ${collector};
        } else if (!trace.skipped) trace.skipped = window !== window.top ? 'subframe' : document.readyState;
        trace.bridgeResult = 'completed';
      } catch (error) { trace.bridgeResult = String(error); }
      return true;
    } });
    if (sync !== true) throw new Error('contextBridge.executeInMainWorld did not complete synchronously');
    contextBridge.exposeInMainWorld('__CANOPY_PRELOAD_BRIDGE_SYNC__', true);
  } catch (error) {
    trace.bridgeResult = String(error);
    contextBridge.exposeInMainWorld('__CANOPY_PRELOAD_BRIDGE_ERROR__', trace);
  }
}
`;
}
