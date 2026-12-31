import 'dart:async';
import 'dart:collection';
import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:flutter/gestures.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_inappwebview/flutter_inappwebview.dart';
import 'package:mobile/ui/core/artifacts/artifact_host_page.dart';
import 'package:mobile/ui/core/artifacts/artifact_no_files_script.dart';
import 'package:mobile/ui/core/artifacts/artifact_tap_gate.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/proxied_page/proxied_page_policy.dart';
import 'package:mobile/ui/core/typography.dart';
import 'package:mobile/ui/core/web_page_process.dart';
import 'package:mobile/ui/core/web_page_routes.dart';
import 'package:provider/provider.dart';

class ArtifactWebView extends StatefulWidget {
  const ArtifactWebView({
    super.key,
    required this.html,
    required this.title,
    required this.network,
    this.inline = false,
    this.scroll,
    this.onState,
    this.onRequest,
    this.onStopped,
    this.onSnapshot,
  });

  final String html;
  final String title;
  final ArtifactNetwork network;
  final bool inline;
  final ArtifactScroll? scroll;
  final ValueChanged<ArtifactHostState>? onState;
  final ValueChanged<ArtifactRequest>? onRequest;
  final VoidCallback? onStopped;
  final ValueChanged<Uint8List>? onSnapshot;

  static Future<void> clearCache() async {
    if (!_android) return;
    await InAppWebViewController.clearAllCache();
  }

  @override
  State<ArtifactWebView> createState() => _ArtifactWebViewState();
}

bool get _android => defaultTargetPlatform == TargetPlatform.android;

class _ArtifactWebViewState extends State<ArtifactWebView> {
  String? _host;
  WebPageHold? _hold;
  WebPageHold? _unused;
  bool _opening = false;
  bool _outdated = false;
  bool _shown = false;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (_opening) return;
    _opening = true;
    unawaited(
      _open(
        DefaultAssetBundle.of(context),
        _android ? context.read<WebPageRoutes>() : null,
      ),
    );
  }

  @override
  void dispose() {
    _unused?.release();
    super.dispose();
  }

  Future<bool> _contained() async {
    for (final feature in [
      WebViewFeature.DOCUMENT_START_SCRIPT,
      if (widget.network.hosts != null) WebViewFeature.PROXY_OVERRIDE,
    ]) {
      if (!await WebViewFeature.isFeatureSupported(feature)) return false;
    }
    return WebPageProcess.canEnd();
  }

  Future<void> _open(AssetBundle assets, WebPageRoutes? routes) async {
    final contained = routes == null || await _contained();
    final host = contained
        ? await assets.loadString(widget.network.asset)
        : null;
    if (!mounted) return;
    setState(() {
      _host = host;
      _outdated = !contained;
      _shown = contained && routes == null;
    });
    if (contained && routes != null) await _take(routes);
  }

  Future<void> _take(WebPageRoutes routes, {bool afterOthers = false}) async {
    final hold = _hold = _unused = routes.hold(
      widget.network.route,
      onWanted: () => _yield(routes),
      afterOthers: afterOthers,
    );
    try {
      if (!await hold.granted) return;
    } on WebPageRouteException {
      if (mounted) widget.onStopped?.call();
      return;
    }
    if (!mounted || _hold != hold) return hold.release();
    setState(() => _shown = true);
  }

  void _yield(WebPageRoutes routes) {
    if (!mounted) return;
    setState(() => _shown = false);
    _unused?.release();
    unawaited(_take(routes, afterOthers: true));
  }

  @override
  Widget build(BuildContext context) => switch (_host) {
    final host? when _shown => _ArtifactPage(
      key: ObjectKey(_hold),
      view: widget,
      host: host,
      hold: _hold,
      onUsed: () => _unused = null,
    ),
    _ when _outdated => const _OutdatedWebView(),
    _ => const SizedBox.expand(),
  };
}

class _ArtifactPage extends StatefulWidget {
  const _ArtifactPage({
    super.key,
    required this.view,
    required this.host,
    required this.hold,
    required this.onUsed,
  });

  final ArtifactWebView view;
  final String host;
  final WebPageHold? hold;
  final VoidCallback onUsed;

  @override
  State<_ArtifactPage> createState() => _ArtifactPageState();
}

class _ArtifactPageState extends State<_ArtifactPage> {
  static const _opening = Duration(milliseconds: 100);
  static const _idle = Duration(seconds: 1);
  static const _afterTap = [50, 150, 300, 600];
  static const _settledReads = 3;
  static const _beat = Duration(seconds: 1);
  static const _missedBeats = 10;
  static const _snapshotReads = {_settledReads, _settledReads + 5};

  final _taps = ArtifactTapGate();
  final _process = WebPageProcess();
  final _opened = Completer<void>();
  InAppWebViewController? _controller;
  Timer? _timer;
  final _tapTimers = <Timer>[];
  String? _theme;
  bool _loaded = false;
  bool _reading = false;
  double? _height;
  int _steady = 0;
  int? _scrolled;

  @override
  void initState() {
    super.initState();
    widget.onUsed();
  }

  late final _settings = InAppWebViewSettings(
    incognito: !_android,
    cacheEnabled: false,
    javaScriptEnabled: true,
    javaScriptBridgeEnabled: false,
    transparentBackground: true,
    useShouldOverrideUrlLoading: true,
    regexToCancelSubFramesLoading: '.*',
    useShouldInterceptRequest: _android,
    useOnDownloadStart: true,
    contentBlockers: _android ? null : widget.view.network.contentBlockers,
    supportMultipleWindows: false,
    javaScriptCanOpenWindowsAutomatically: false,
    allowFileAccess: false,
    allowContentAccess: false,
    allowFileAccessFromFileURLs: false,
    allowUniversalAccessFromFileURLs: false,
    domStorageEnabled: false,
    databaseEnabled: false,
    thirdPartyCookiesEnabled: false,
    sharedCookiesEnabled: false,
    geolocationEnabled: false,
    mediaPlaybackRequiresUserGesture: true,
    allowsInlineMediaPlayback: true,
    allowsLinkPreview: false,
    applePayAPIEnabled: false,
    supportZoom: !widget.view.inline,
    builtInZoomControls: !widget.view.inline,
    displayZoomControls: false,
    disableVerticalScroll: widget.view.inline,
    disableHorizontalScroll: widget.view.inline,
    verticalScrollBarEnabled: false,
    horizontalScrollBarEnabled: false,
    textZoom: widget.view.inline ? 100 : null,
  );

  static final _userScripts = UnmodifiableListView<UserScript>([
    for (final source in [proxiedPageNoWebRtcScript, artifactNoFilesScript])
      UserScript(
        source: source,
        injectionTime: UserScriptInjectionTime.AT_DOCUMENT_START,
        forMainFrameOnly: false,
      ),
  ]);

  static final _eager = {
    const Factory<OneSequenceGestureRecognizer>(EagerGestureRecognizer.new),
  };

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final theme = jsonEncode(artifactTheme(context));
    if (theme == _theme) return;
    final changed = _theme != null;
    _theme = theme;
    if (!changed || !_loaded) return;
    unawaited(_run('artifactHost.applyTheme($theme)'));
    _resettle();
  }

  @override
  void didUpdateWidget(_ArtifactPage old) {
    super.didUpdateWidget(old);
    if (!_loaded) return;
    if (old.view.html != widget.view.html) {
      unawaited(_load());
    } else if (old.view.scroll != widget.view.scroll) {
      _schedule(Duration.zero);
    }
  }

  @override
  void dispose() {
    _timer?.cancel();
    for (final timer in _tapTimers) {
      timer.cancel();
    }
    unawaited(_close());
    super.dispose();
  }

  Future<void> _close() async {
    final hold = widget.hold;
    await _process.closed();
    hold?.release();
  }

  Future<Object?> _run(String source) =>
      _ask((page) => page.evaluateJavascript(source: source));

  Future<T?> _ask<T>(
    Future<T?> Function(InAppWebViewController page) ask,
  ) async {
    final controller = _controller;
    if (controller == null || !mounted) return null;
    try {
      return await _answer(ask(controller));
    } on PlatformException {
      if (mounted) widget.view.onStopped?.call();
      return null;
    } on TimeoutException {
      if (!await _process.end() && mounted) widget.view.onStopped?.call();
      return null;
    }
  }

  Future<T?> _answer<T>(Future<T?> asked) async {
    for (var missed = 1; ; missed++) {
      try {
        return await asked.timeout(_beat);
      } on TimeoutException {
        if (!mounted || missed >= _missedBeats) rethrow;
        if (!_onScreen) missed = 0;
      }
    }
  }

  static bool get _onScreen => switch (WidgetsBinding.instance.lifecycleState) {
    AppLifecycleState.hidden ||
    AppLifecycleState.paused ||
    AppLifecycleState.detached => false,
    AppLifecycleState.resumed || AppLifecycleState.inactive || null => true,
  };

  void _resettle() {
    _steady = 0;
    _schedule(_opening);
  }

  Future<void> _load() async {
    _loaded = true;
    final document = jsonEncode({
      'html': widget.view.html,
      'title': widget.view.title,
      'inline': widget.view.inline,
    });
    await _run('artifactHost.load(Object.assign($document, {theme: $_theme}))');
    if (mounted) _resettle();
  }

  void _schedule(Duration delay) {
    _timer?.cancel();
    _timer = Timer(delay, () => unawaited(_read(repeat: true)));
  }

  Future<void> _read({bool repeat = false}) async {
    if (!_reading) {
      _reading = true;
      final state = ArtifactHostState.parse(await _run('artifactHost.read()'));
      _reading = false;
      if (!mounted) return;
      if (state != null) await _apply(state);
    }
    if (!mounted || !repeat) return;
    _schedule(_steady >= _settledReads ? _idle : _opening);
  }

  Future<void> _apply(ArtifactHostState state) async {
    widget.view.onState?.call(state);
    if (state.phase == ArtifactPhase.ready) {
      _steady = state.height == _height ? _steady + 1 : 0;
      _height = state.height;
      if (widget.view.scroll case final scroll? when scroll.key != _scrolled) {
        _scrolled = scroll.key;
        await _run('artifactHost.scrollTo(${jsonEncode(scroll.fragment)})');
        if (!mounted) return;
      }
    }
    if (state.request case final request?) {
      final tapped = _taps.take();
      if ((tapped || MediaQuery.accessibleNavigationOf(context)) &&
          (ModalRoute.isCurrentOf(context) ?? true)) {
        widget.view.onRequest?.call(request);
      }
    }
    if (widget.view.onSnapshot != null &&
        state.height != null &&
        _snapshotReads.contains(_steady)) {
      final snapshot = await _ask((page) => page.takeScreenshot());
      if (mounted && snapshot != null) widget.view.onSnapshot?.call(snapshot);
    }
  }

  void _tapped() {
    for (final timer in _tapTimers) {
      timer.cancel();
    }
    _tapTimers
      ..clear()
      ..addAll([
        for (final delay in _afterTap)
          Timer(Duration(milliseconds: delay), () => unawaited(_read())),
      ]);
  }

  Future<WebResourceResponse?> _intercept(Uri url) async =>
      widget.view.network.allowsRequest(url)
      ? null
      : WebResourceResponse(
          contentType: 'text/plain',
          statusCode: 403,
          reasonPhrase: 'Forbidden',
          data: Uint8List(0),
        );

  @override
  Widget build(BuildContext context) => Listener(
    onPointerDown: (event) => _taps.down(event.pointer, event.position),
    onPointerUp: (event) {
      if (_taps.up(event.pointer, event.position)) _tapped();
    },
    onPointerCancel: (event) => _taps.cancel(event.pointer),
    child: _webView(),
  );

  Widget _webView() => InAppWebView(
    key: const ValueKey('artifact-web-view'),
    initialData: InAppWebViewInitialData(
      data: widget.host,
      baseUrl: WebUri('about:blank'),
      historyUrl: WebUri('about:blank'),
    ),
    initialSettings: _settings,
    initialUserScripts: _userScripts,
    gestureRecognizers: widget.view.inline ? null : _eager,
    onWebViewCreated: (controller) {
      _controller = controller;
      unawaited(_process.opened(controller));
      unawaited(_ask((_) => _opened.future));
    },
    onLoadStop: (_, _) {
      if (_loaded) return;
      _opened.complete();
      unawaited(_load());
    },
    shouldOverrideUrlLoading: (_, action) async =>
        artifactMayNavigate(
          action.request.url,
          mainFrame: action.isForMainFrame,
        )
        ? NavigationActionPolicy.ALLOW
        : NavigationActionPolicy.CANCEL,
    shouldInterceptRequest: (_, request) => _intercept(request.url),
    onCreateWindow: (_, _) async => false,
    onDownloadStarting: (_, _) async => DownloadStartResponse(
      handled: true,
      action: DownloadStartResponseAction.CANCEL,
    ),
    onShowFileChooser: (_, _) async =>
        ShowFileChooserResponse(handledByClient: true),
    onPermissionRequest: (_, request) async => PermissionResponse(
      resources: request.resources,
      action: PermissionResponseAction.DENY,
    ),
    onGeolocationPermissionsShowPrompt: (_, origin) async =>
        GeolocationPermissionShowPromptResponse(
          origin: origin,
          allow: false,
          retain: false,
        ),
    onReceivedHttpAuthRequest: (_, _) async =>
        HttpAuthResponse(action: HttpAuthResponseAction.CANCEL),
    onJsAlert: (_, _) async => JsAlertResponse(handledByClient: true),
    onJsConfirm: (_, _) async => JsConfirmResponse(handledByClient: true),
    onJsPrompt: (_, _) async => JsPromptResponse(handledByClient: true),
    onRenderProcessGone: (_, _) => widget.view.onStopped?.call(),
    onWebContentProcessDidTerminate: (_) => widget.view.onStopped?.call(),
  );
}

class _OutdatedWebView extends StatelessWidget {
  const _OutdatedWebView();

  @override
  Widget build(BuildContext context) => Center(
    child: Text(
      'Update Android or Android System WebView to see this.',
      textAlign: TextAlign.center,
      style: AppTypography.bodySmall.copyWith(
        color: AppColors.of(context).foregroundSecondary,
      ),
    ),
  );
}
