import {
  ONE_WINDOW_CAPABILITIES,
  oneWindowChannelsFor,
  oneWindowControllerProfile,
  oneWindowHostCapabilitySet,
  oneWindowInvocationAllowed,
  type OneWindowCapability,
} from '@canopy/protocol/remote-control/channels';
import {
  withoutPluginBase,
  withoutSendSteerIntent,
  type HelloResult,
  type RemoteVersion,
} from '../remote-protocol';
import type { WindowlessSessionPolicy } from './paired-computer-connections';

export function createOneWindowSessionPolicy(
  local: RemoteVersion,
): WindowlessSessionPolicy {
  const capabilitiesByHello = new WeakMap<
    HelloResult,
    ReadonlySet<OneWindowCapability>
  >();
  const channelsByHello = new WeakMap<HelloResult, ReadonlySet<string>>();
  const capabilitiesOf = (
    hello: HelloResult,
  ): ReadonlySet<OneWindowCapability> => {
    let capabilities = capabilitiesByHello.get(hello);
    if (!capabilities) {
      capabilities =
        oneWindowHostCapabilitySet(hello, local) ??
        new Set<OneWindowCapability>();
      capabilitiesByHello.set(hello, capabilities);
    }
    return capabilities;
  };
  const channelsOf = (hello: HelloResult): ReadonlySet<string> => {
    let channels = channelsByHello.get(hello);
    if (!channels) {
      channels = oneWindowChannelsFor(Array.from(capabilitiesOf(hello)));
      channelsByHello.set(hello, channels);
    }
    return channels;
  };
  return {
    controllerProfile: oneWindowControllerProfile,
    allowsChannel: (channel, hello) => channelsOf(hello).has(channel),
    allowsInvocation: (channel, args, hello) =>
      channelsOf(hello).has(channel) &&
      oneWindowInvocationAllowed(channel, args, capabilitiesOf(hello)),
    prepareInvocation: (channel, args, hello) => {
      const capabilities = capabilitiesOf(hello);
      const send = capabilities.has('steerIntent')
        ? args
        : withoutSendSteerIntent(channel, args);
      return [
        ...(capabilities.has('pluginBase')
          ? send
          : withoutPluginBase(channel, send)),
      ];
    },
  };
}

export function oneWindowHostCapabilities(
  hello: HelloResult,
  local: RemoteVersion,
): OneWindowCapability[] {
  const capabilities = oneWindowHostCapabilitySet(hello, local);
  if (!capabilities) return [];
  return ONE_WINDOW_CAPABILITIES.filter((capability) =>
    capabilities.has(capability),
  );
}

export interface OneWindowSwitch {
  isEnabled: () => boolean;
  onChange: (listener: (enabled: boolean) => void) => () => void;
}

export function followOneWindowSwitch(
  service: {
    setWindowlessSession: (policy: WindowlessSessionPolicy | null) => void;
  },
  oneWindow: OneWindowSwitch,
  policy: WindowlessSessionPolicy,
): () => void {
  const apply = (enabled: boolean): void =>
    service.setWindowlessSession(enabled ? policy : null);
  const stop = oneWindow.onChange(apply);
  apply(oneWindow.isEnabled());
  return stop;
}
