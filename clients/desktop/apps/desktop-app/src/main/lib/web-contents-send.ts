import { recordIpcSend } from '@canopy/desktop-shared/node/work-counters';
import { isRendererSchemeUrl } from '@canopy/desktop-shared/lib/renderer-scheme';

export interface IpcSendTarget {
  send(channel: string, ...args: unknown[]): void;
  getURL?(): string;
}

export type IpcWindowLabel =
  | 'main'
  | 'app-advisor'
  | 'aux'
  | 'browser'
  | 'unknown';

const labels = new WeakMap<object, IpcWindowLabel>();
const devRendererUrl = process.env['ELECTRON_RENDERER_URL'];

function labelForUrl(url: string): IpcWindowLabel {
  if (url === 'about:blank') return 'aux';
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return 'unknown';
  }
  if (parsed.searchParams.get('surface') === 'app-advisor')
    return 'app-advisor';
  if (
    parsed.protocol === 'file:' ||
    isRendererSchemeUrl(url) ||
    (devRendererUrl !== undefined && url.startsWith(devRendererUrl))
  ) {
    return 'main';
  }
  return 'browser';
}

export function registerIpcSurface(
  target: object,
  label: IpcWindowLabel,
): void {
  labels.set(target, label);
}

export function ipcWindowLabel(target: IpcSendTarget): IpcWindowLabel {
  const cached = labels.get(target);
  if (cached) return cached;
  let url = '';
  try {
    url = target.getURL?.() ?? '';
  } catch {
    return 'unknown';
  }
  if (!url) return 'unknown';
  const label = labelForUrl(url);
  if (url !== 'about:blank' && label !== 'unknown') labels.set(target, label);
  return label;
}

export function recordWebContentsSend(
  target: IpcSendTarget,
  channel: string,
  args: readonly unknown[],
): void {
  try {
    recordIpcSend(channel, ipcWindowLabel(target), args);
  } catch {}
}

type RendererDeliveryBarrier = (target: object, channel: string) => void;

const deliveryBarriers: RendererDeliveryBarrier[] = [];

export function addRendererDeliveryBarrier(
  barrier: RendererDeliveryBarrier,
): () => void {
  deliveryBarriers.push(barrier);
  return (): void => {
    const index = deliveryBarriers.indexOf(barrier);
    if (index >= 0) deliveryBarriers.splice(index, 1);
  };
}

export function runRendererDeliveryBarriers(
  target: object,
  channel: string,
): void {
  if (deliveryBarriers.length === 0) return;
  for (const barrier of deliveryBarriers.slice()) {
    try {
      barrier(target, channel);
    } catch {}
  }
}

export interface RendererMessageEncoder {
  encode(target: object, message: unknown): unknown;
  discard(target: object, message: unknown): void;
}

const messageEncoders = new Map<string, RendererMessageEncoder>();

export type RendererDeliveryFilter = (
  target: object,
  args: readonly unknown[],
) => boolean;

const deliveryFilters = new Map<string, RendererDeliveryFilter>();

export function setRendererDeliveryFilter(
  channel: string,
  filter: RendererDeliveryFilter,
): () => void {
  deliveryFilters.set(channel, filter);
  return (): void => {
    if (deliveryFilters.get(channel) === filter)
      deliveryFilters.delete(channel);
  };
}

export function setRendererMessageEncoder(
  channel: string,
  encoder: RendererMessageEncoder,
): () => void {
  messageEncoders.set(channel, encoder);
  return (): void => {
    if (messageEncoders.get(channel) === encoder)
      messageEncoders.delete(channel);
  };
}

export type WebContentsSendInterceptor = (
  channel: string,
  args: readonly unknown[],
) => boolean;

const sendInterceptors = new WeakMap<object, WebContentsSendInterceptor>();

export function interceptWebContentsSends(
  target: object,
  interceptor: WebContentsSendInterceptor,
): () => void {
  sendInterceptors.set(target, interceptor);
  return (): void => {
    if (sendInterceptors.get(target) === interceptor)
      sendInterceptors.delete(target);
  };
}

export type WebContentsSendObserver = (
  target: object,
  channel: string,
  args: readonly unknown[],
) => void;

const sendObservers: WebContentsSendObserver[] = [];

export function observeWebContentsSends(
  observer: WebContentsSendObserver,
): () => void {
  sendObservers.push(observer);
  return (): void => {
    const index = sendObservers.indexOf(observer);
    if (index >= 0) sendObservers.splice(index, 1);
  };
}

function notifySendObservers(
  target: object,
  channel: string,
  args: readonly unknown[],
): void {
  if (sendObservers.length === 0) return;
  for (const observer of sendObservers.slice()) {
    try {
      observer(target, channel, args);
    } catch {}
  }
}

function deliverToWebContents(
  target: IpcSendTarget,
  channel: string,
  args: unknown[],
  send: (sentArgs: unknown[]) => void,
  notify = true,
): void {
  const encoder = messageEncoders.get(channel);
  if (encoder === undefined || args.length !== 1) {
    send(args);
    recordWebContentsSend(target, channel, args);
    if (notify) notifySendObservers(target, channel, args);
    return;
  }
  const message: unknown = args[0];
  const encoded = encoder.encode(target, message);
  try {
    send([encoded]);
  } catch (error) {
    encoder.discard(target, message);
    throw error;
  }
  recordWebContentsSend(target, channel, [encoded]);
  if (notify) notifySendObservers(target, channel, args);
}

const sendRedirects = new WeakMap<object, () => IpcSendTarget | null>();

export function redirectIpcSends(
  from: object,
  to: () => IpcSendTarget | null,
): () => void {
  sendRedirects.set(from, to);
  return (): void => {
    if (sendRedirects.get(from) === to) sendRedirects.delete(from);
  };
}

export type OutboundMessageGate = (
  channel: string,
  args: readonly unknown[],
) => boolean;

let outboundGate: OutboundMessageGate | null = null;

export function setOutboundMessageGate(gate: OutboundMessageGate): () => void {
  outboundGate = gate;
  return (): void => {
    if (outboundGate === gate) outboundGate = null;
  };
}

export function isOutboundMessageBlocked(
  channel: string,
  args: readonly unknown[],
): boolean {
  try {
    return outboundGate?.(channel, args) === true;
  } catch {
    return true;
  }
}

export function sendToWebContents(
  addressed: IpcSendTarget,
  channel: string,
  ...args: unknown[]
): void {
  sendMessage(addressed, channel, args, true);
}

export function retryRendererDelivery(
  addressed: IpcSendTarget,
  channel: string,
  ...args: unknown[]
): void {
  sendMessage(addressed, channel, args, false);
}

function sendMessage(
  addressed: IpcSendTarget,
  channel: string,
  args: unknown[],
  notify: boolean,
): void {
  if (isOutboundMessageBlocked(channel, args)) return;
  const target = sendRedirects.get(addressed)?.() ?? addressed;
  if (deliveryFilters.get(channel)?.(target, args)) {
    if (notify) notifySendObservers(target, channel, args);
    return;
  }
  runRendererDeliveryBarriers(target, channel);
  const interceptor = sendInterceptors.get(target);
  if (interceptor !== undefined && interceptor(channel, args)) {
    recordWebContentsSend(target, channel, args);
    return;
  }
  deliverToWebContents(
    target,
    channel,
    args,
    (sentArgs): void => {
      target.send(channel, ...sentArgs);
    },
    notify,
  );
}

export function sendWrappedToWebContents(
  target: IpcSendTarget,
  envelopeChannel: string,
  channel: string,
  args: unknown[],
): void {
  if (deliveryFilters.get(channel)?.(target, args)) {
    notifySendObservers(target, channel, args);
    return;
  }
  runRendererDeliveryBarriers(target, channel);
  deliverToWebContents(target, channel, args, (sentArgs): void => {
    target.send(envelopeChannel, channel, sentArgs);
  });
}
