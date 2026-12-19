import type { DaemonRouteRegistryDomain } from './types';

export const ANNOTATION_ROUTE_REGISTRY: DaemonRouteRegistryDomain = {
  leaseBoundOperations: [
    'core.annotation.document.get',
    'core.annotation.thread.get',
    'core.annotation.thread.list',
    'core.annotation.document.save',
    'core.annotation.document.append',
    'core.annotation.document.dismiss',
    'core.annotation.thread.reply',
  ],
};
