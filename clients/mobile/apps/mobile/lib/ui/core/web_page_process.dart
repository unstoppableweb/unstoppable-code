import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:flutter_inappwebview/flutter_inappwebview.dart';

final class WebPageProcess {
  static const _channel = MethodChannel(
    'com.unstoppabledomains.canopy/web_pages',
  );

  static Future<bool> canEnd() async =>
      await WebViewFeature.isFeatureSupported(
        WebViewFeature.WEB_VIEW_RENDERER_TERMINATE,
      ) &&
      await InAppWebViewController.isMultiProcessEnabled();

  Object? _page;

  Future<void> opened(InAppWebViewController page) async {
    if (defaultTargetPlatform != TargetPlatform.android) return;
    final id = _page = page.getViewId();
    await _channel.invokeMethod<void>('opened', id);
  }

  Future<bool> end() async {
    final id = _page;
    return id != null &&
        (await _channel.invokeMethod<bool>('end', id) ?? false);
  }

  Future<void> closed() async {
    final id = _page;
    _page = null;
    if (id != null) await _channel.invokeMethod<void>('closed', id);
  }
}
