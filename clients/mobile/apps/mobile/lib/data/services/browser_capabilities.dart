import 'package:flutter/services.dart';

abstract interface class BrowserCapabilities {
  Future<bool> supportsHttpsAuthTabRedirect();
}

final class PlatformBrowserCapabilities implements BrowserCapabilities {
  const PlatformBrowserCapabilities();

  static const String channelName =
      'com.unstoppabledomains.canopy/browser_capabilities';

  static const MethodChannel _channel = MethodChannel(channelName);

  @override
  Future<bool> supportsHttpsAuthTabRedirect() async {
    try {
      return await _channel.invokeMethod<bool>(
            'supportsHttpsAuthTabRedirect',
          ) ??
          false;
    } on Object {
      return false;
    }
  }
}
