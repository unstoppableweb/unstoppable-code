/*
 * The Ledger storage worker, loaded as the app loads its bundled
 * ledger-storage-worker.js: as CommonJS. Started from its own path, Node would
 * load packages/core-runtime/src/node/ledger/storage-worker.ts as an ES module
 * (core-runtime is "type": "module"), and its extensionless imports would not
 * resolve; required from here, tsx's require hook compiles it like the app's
 * build does.
 */
import '@canopy/core-runtime/node/ledger/storage-worker';
