import 'dart:io';

import 'package:computer_connect_core/computer_connect_core.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter_inappwebview/flutter_inappwebview.dart';
import 'package:mobile/ui/core/proxied_page/proxied_page_storage.dart';
import 'package:mobile/ui/core/web_page_routes.dart';
import 'package:shared_preferences/shared_preferences.dart';

Future<void> applyWebPageRoute(WebPageRoute route) async {
  final proxies = ProxyController.instance();
  switch (route) {
    case OpenWebPageRoute():
      if (await WebViewFeature.isFeatureSupported(
        WebViewFeature.PROXY_OVERRIDE,
      )) {
        await proxies.clearProxyOverride();
      }
    case HostsWebPageRoute(:final hosts):
      await proxies.setProxyOverride(
        settings: ProxySettings(
          proxyRules: [ProxyRule(url: 'http://127.0.0.1:1')],
          bypassRules: hosts.toList(),
          removeImplicitRules: true,
        ),
      );
    case ProxiedWebPageRoute(:final proxy):
      await proxies.setProxyOverride(
        settings: ProxySettings(
          proxyRules: [ProxyRule(url: 'http://${proxy.host}:${proxy.port}')],
          removeImplicitRules: true,
        ),
      );
  }
}

final class PlatformProxiedPageWebData implements ProxiedPageWebData {
  PlatformProxiedPageWebData(this._routes);

  final WebPageRoutes _routes;
  WebPageHold? _hold;

  static bool get _ios => defaultTargetPlatform == TargetPlatform.iOS;
  static bool get _android => defaultTargetPlatform == TargetPlatform.android;

  static int? _iosMajor() {
    final match = RegExp(
      r'(\d+)\.',
    ).firstMatch(Platform.operatingSystemVersion);
    return match == null ? null : int.tryParse(match.group(1)!);
  }

  @override
  Future<bool> supported() async {
    if (_ios) return (_iosMajor() ?? 0) >= 17;
    if (_android) {
      return WebViewFeature.isFeatureSupported(WebViewFeature.PROXY_OVERRIDE);
    }
    return false;
  }

  @override
  Future<void> setRoute(LiveShareProxyView proxy) async {
    if (_android) {
      final last = _hold;
      final hold = _hold = _routes.hold(ProxiedWebPageRoute(proxy));
      last?.release();
      await hold.granted;
      return;
    }
    await ProxyController.instance().setProxyOverride(
      settings: ProxySettings(
        proxyRules: [
          ProxyRule(
            url: 'http://${proxy.host}:${proxy.port}',
            username: proxy.username,
            password: proxy.password,
          ),
        ],
      ),
    );
  }

  @override
  Future<void> removeRoute() async {
    if (_android) {
      _hold?.release();
      _hold = null;
      return _routes.clear();
    }
    if (!await supported()) return;
    await ProxyController.instance().clearProxyOverride();
  }

  @override
  Future<void> clearData() async {
    if (_ios) {
      await WebStorageManager.instance().removeDataModifiedSince(
        dataTypes: WebsiteDataType.ALL,
        date: DateTime.fromMillisecondsSinceEpoch(0),
      );
    } else if (_android) {
      await CookieManager.instance().deleteAllCookies();
      await WebStorageManager.instance().deleteAllData();
      await InAppWebViewController.clearAllCache();
    }
  }
}

final class SharedPrefsProxiedPageRouteMarker
    implements ProxiedPageRouteMarker {
  const SharedPrefsProxiedPageRouteMarker();

  static const String _key = 'canopy.live_share.routed';

  @override
  Future<bool> isSet() async =>
      (await SharedPreferences.getInstance()).getBool(_key) ?? false;

  @override
  Future<void> set(bool value) async {
    final prefs = await SharedPreferences.getInstance();
    if (!await prefs.setBool(_key, value)) {
      throw StateError('Proxied page route marker not saved');
    }
  }
}
