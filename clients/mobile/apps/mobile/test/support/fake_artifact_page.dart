import 'dart:async';
import 'dart:convert';

import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_inappwebview/flutter_inappwebview.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:mobile/app/proxied_page_web_data.dart';
import 'package:mobile/ui/core/web_page_routes.dart';
import 'package:provider/provider.dart';

import 'tiny_png.dart';

final class FakeArtifactPages extends InAppWebViewPlatform {
  FakeArtifactPages.install() {
    InAppWebViewPlatform.instance = this;
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(
          const MethodChannel('com.unstoppabledomains.canopy/web_pages'),
          (call) async => _process(call.method, call.arguments),
        );
  }

  final open = <FakeArtifactPage>[];
  final opened = <FakeArtifactPage>[];

  final missing = <WebViewFeature>{};
  bool multiProcess = true;
  double? height = 240;
  Completer<void>? frozen;
  final cacheClears = <int>[];
  final saved = <String>{};
  final process = <Object?>{};
  final routes = WebPageRoutes(applyWebPageRoute);
  final routed = <String>[];
  bool routeFails = false;
  Completer<void>? closing;

  Widget provide(Widget app) => Provider.value(value: routes, child: app);

  Future<void> _route(String route) async {
    if (routeFails) throw PlatformException(code: 'refused');
    routed.add('$route with ${open.length} open');
  }

  Future<Object?> _process(String method, Object? id) async {
    switch (method) {
      case 'opened':
        process.add(id);
      case 'closed':
        process.remove(id);
        await closing?.future;
      case 'end' when process.contains(id):
        endProcess();
        return true;
    }
    return null;
  }

  void endProcess() {
    frozen?.complete();
    frozen = null;
    for (final page in open.toList()) {
      page.view.onRenderProcessGone?.call(
        page.controller,
        RenderProcessGoneDetail(didCrash: false),
      );
    }
  }

  FakeArtifactPage get single => open.single;

  @override
  PlatformWebViewFeature createPlatformWebViewFeatureStatic() =>
      _Features(this);

  @override
  PlatformProxyController createPlatformProxyController(
    PlatformProxyControllerCreationParams params,
  ) => _Proxies(params);

  @override
  PlatformCookieManager createPlatformCookieManager(
    PlatformCookieManagerCreationParams params,
  ) => _Cookies(params);

  @override
  PlatformWebStorageManager createPlatformWebStorageManager(
    PlatformWebStorageManagerCreationParams params,
  ) => _Storage(params);

  @override
  PlatformInAppWebViewController createPlatformInAppWebViewControllerStatic() =>
      _Cache(this);

  @override
  PlatformInAppWebViewWidget createPlatformInAppWebViewWidget(
    PlatformInAppWebViewWidgetCreationParams params,
  ) => _PageWidget(params, this);
}

final class FakeArtifactPage extends PlatformInAppWebViewController {
  FakeArtifactPage(this.view, this.pages)
    : super.implementation(
        const PlatformInAppWebViewControllerCreationParams(id: 0),
      );

  PlatformInAppWebViewWidgetCreationParams view;
  final FakeArtifactPages pages;
  final loads = <Map<String, dynamic>>[];
  late final _id = pages.opened.length;
  final scrolls = <String>[];
  Map<String, Object?>? request;
  String phase = 'ready';
  double? height;
  int snapshots = 0;

  late final InAppWebViewController controller =
      switch (view.controllerFromPlatform!(this)) {
        final InAppWebViewController controller => controller,
        final other => throw StateError('Not a controller: $other'),
      };

  InAppWebViewSettings get settings => view.initialSettings!;
  String get html => '${loads.last['html']}';

  Future<bool> mayNavigate(String url, {bool mainFrame = true}) async =>
      await view.shouldOverrideUrlLoading!(
        controller,
        NavigationAction(
          request: URLRequest(url: WebUri(url)),
          isForMainFrame: mainFrame,
        ),
      ) ==
      NavigationActionPolicy.ALLOW;

  Future<bool> mayRequest(String url) async =>
      await view.shouldInterceptRequest!(
        controller,
        WebResourceRequest(url: WebUri(url)),
      ) ==
      null;

  @override
  int getViewId() => _id;

  @override
  Future<dynamic> evaluateJavascript({
    required String source,
    ContentWorld? contentWorld,
  }) async {
    await pages.frozen?.future;
    if (source == 'artifactHost.read()') {
      final taken = request;
      request = null;
      return jsonEncode({'phase': phase, 'height': height, 'request': taken});
    }
    final load = RegExp(
      r'^artifactHost\.load\(Object\.assign\((.*), \{theme: \{.*\}\}\)\)$',
      dotAll: true,
    ).firstMatch(source);
    if (load != null) {
      loads.add({...jsonDecode(load.group(1)!)});
      return null;
    }
    final scroll = RegExp(
      r'^artifactHost\.scrollTo\((.*)\)$',
    ).firstMatch(source);
    if (scroll != null) scrolls.add('${jsonDecode(scroll.group(1)!)}');
    return null;
  }

  @override
  Future<Uint8List?> takeScreenshot({
    ScreenshotConfiguration? screenshotConfiguration,
  }) async {
    await pages.frozen?.future;
    snapshots++;
    return tinyPngBytes;
  }

  @override
  void dispose({bool isKeepAlive = false}) {}
}

final class _Cache extends PlatformInAppWebViewController {
  _Cache(this.pages)
    : super.implementation(
        const PlatformInAppWebViewControllerCreationParams(id: null),
      );

  final FakeArtifactPages pages;

  @override
  Future<bool> isMultiProcessEnabled() async => pages.multiProcess;

  @override
  Future<void> clearAllCache({bool includeDiskFiles = true}) async =>
      pages.cacheClears.add(pages.open.length);
}

FakeArtifactPages get _pages => switch (InAppWebViewPlatform.instance) {
  final FakeArtifactPages pages => pages,
  final other => throw StateError('No fake pages: $other'),
};

final class _Cookies extends PlatformCookieManager {
  _Cookies(super.params) : super.implementation();

  @override
  Future<bool> deleteAllCookies() async => _pages.saved.remove('cookies');
}

final class _Storage extends PlatformWebStorageManager {
  _Storage(super.params) : super.implementation();

  @override
  Future<void> deleteAllData() async => _pages.saved.remove('storage');
}

final class _Proxies extends PlatformProxyController {
  _Proxies(super.params) : super.implementation();

  @override
  Future<void> setProxyOverride({required ProxySettings settings}) =>
      _pages._route(
        '${settings.proxyRules.single.url} '
        '${settings.removeImplicitRules} ${settings.bypassRules}',
      );

  @override
  Future<void> clearProxyOverride() => _pages._route('open');
}

final class _Features extends PlatformWebViewFeature {
  _Features(this.pages)
    : super.implementation(const PlatformWebViewFeatureCreationParams());

  final FakeArtifactPages pages;

  @override
  Future<bool> isFeatureSupported(WebViewFeature feature) async =>
      !pages.missing.contains(feature);
}

final class _PageWidget extends PlatformInAppWebViewWidget {
  _PageWidget(super.params, this.pages) : super.implementation();

  final FakeArtifactPages pages;

  @override
  Widget build(BuildContext context) => _Page(params: params, pages: pages);

  @override
  T controllerFromPlatform<T>(PlatformInAppWebViewController controller) =>
      switch (params.controllerFromPlatform!(controller)) {
        final T controller => controller,
        final other => throw StateError('Not a controller: $other'),
      };

  @override
  void dispose() {}
}

class _Page extends StatefulWidget {
  const _Page({required this.params, required this.pages});

  final PlatformInAppWebViewWidgetCreationParams params;
  final FakeArtifactPages pages;

  @override
  State<_Page> createState() => _PageState();
}

class _PageState extends State<_Page> {
  late final _page = FakeArtifactPage(widget.params, widget.pages)
    ..height = widget.pages.height;

  @override
  void initState() {
    super.initState();
    widget.pages.open.add(_page);
    widget.pages.opened.add(_page);
    widget.params.onWebViewCreated?.call(_page.controller);
    unawaited(_loaded());
  }

  Future<void> _loaded() async {
    if (widget.pages.frozen case final frozen?) await frozen.future;
    if (!mounted) return;
    widget.params.onLoadStop?.call(_page.controller, WebUri('about:blank'));
  }

  @override
  void didUpdateWidget(_Page old) {
    super.didUpdateWidget(old);
    _page.view = widget.params;
  }

  @override
  void dispose() {
    widget.pages.open.remove(_page);
    super.dispose();
  }

  @override
  Widget build(BuildContext context) =>
      const ColoredBox(color: Color(0xff808080), child: SizedBox.expand());
}
