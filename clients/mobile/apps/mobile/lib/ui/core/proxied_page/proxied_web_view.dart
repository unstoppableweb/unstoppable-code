import 'dart:async';
import 'dart:collection';

import 'package:computer_connect_core/computer_connect_core.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter_inappwebview/flutter_inappwebview.dart';
import 'package:mobile/core/design-system/button/canopy_button.dart';
import 'package:mobile/ui/core/dimens.dart';
import 'package:mobile/ui/core/proxied_page/proxied_page_policy.dart';
import 'package:mobile/ui/core/web_page_process.dart';
import 'package:mobile/ui/core/web_page_routes.dart';
import 'package:provider/provider.dart';

const proxiedPageWarmUpHost = 'proxy-warm-up.invalid';
const proxiedPageWarmUpUrl = 'https://$proxiedPageWarmUpHost/';

class ProxiedWebView extends StatefulWidget {
  const ProxiedWebView({
    super.key,
    required this.url,
    required this.proxy,
    required this.failedText,
    this.mayNavigate = proxiedPageMayNavigate,
    this.reloads = 0,
  });

  final String url;
  final LiveShareProxyView proxy;

  final String failedText;
  final bool Function(Uri url, {required bool mainFrame}) mayNavigate;
  final int reloads;

  @override
  State<ProxiedWebView> createState() => _ProxiedWebViewState();
}

class _ProxiedWebViewState extends State<ProxiedWebView> {
  static final _android = defaultTargetPlatform == TargetPlatform.android;

  final _process = WebPageProcess();
  WebPageRoutes? _routes;
  InAppWebViewController? _controller;

  bool _warm = !_android;

  bool _failed = false;
  bool _ended = false;

  late final _settings = InAppWebViewSettings(
    incognito: _android,
    javaScriptEnabled: true,
    javaScriptBridgeEnabled: false,
    useShouldOverrideUrlLoading: true,
    useOnDownloadStart: true,
    supportMultipleWindows: false,
    javaScriptCanOpenWindowsAutomatically: false,
    allowFileAccess: false,
    allowContentAccess: false,
    allowFileAccessFromFileURLs: false,
    allowUniversalAccessFromFileURLs: false,
    geolocationEnabled: false,
    mediaPlaybackRequiresUserGesture: true,
    allowsInlineMediaPlayback: true,
    allowsLinkPreview: false,
    sharedCookiesEnabled: false,
    applePayAPIEnabled: false,
  );

  static final _userScripts = UnmodifiableListView<UserScript>([
    UserScript(
      source: proxiedPageNoWebRtcScript,
      injectionTime: UserScriptInjectionTime.AT_DOCUMENT_START,
      forMainFrameOnly: false,
    ),
  ]);

  @override
  void initState() {
    super.initState();
    if (_android) _routes = context.read<WebPageRoutes>();
  }

  @override
  void dispose() {
    _close();
    super.dispose();
  }

  void _close() {
    final closed = _process.closed();
    unawaited(_routes?.closing(closed) ?? closed);
  }

  @override
  void didUpdateWidget(ProxiedWebView old) {
    super.didUpdateWidget(old);
    if (_ended) {
      if (old.url != widget.url || old.reloads != widget.reloads) _retry();
      return;
    }
    if (!_warm) return;
    if (old.url != widget.url) {
      _failed = false;
      _load(widget.url);
    } else if (old.reloads != widget.reloads) {
      _reload();
    }
  }

  void _reload() {
    if (_failed) return _retry();
    unawaited(_controller?.reload());
  }

  void _warmed(Uri? url) {
    if (_warm || url?.host != proxiedPageWarmUpHost) return;
    _warm = true;
    _load(widget.url);
  }

  void _load(String url) {
    final uri = Uri.tryParse(url);
    if (uri == null || !widget.mayNavigate(uri, mainFrame: true)) return;
    _controller?.loadUrl(urlRequest: URLRequest(url: WebUri.uri(uri)));
  }

  void _pageFailed(Uri? url) {
    if (!_warm || url?.host == proxiedPageWarmUpHost || !mounted) return;
    setState(() => _failed = true);
  }

  void _processEnded() {
    _controller = null;
    if (!mounted) return;
    setState(() => _failed = _ended = true);
    WidgetsBinding.instance.addPostFrameCallback((_) => _close());
  }

  void _retry() {
    if (_ended) {
      setState(() {
        _failed = _ended = false;
        _warm = !_android;
      });
      return;
    }
    setState(() => _failed = false);
    _load(widget.url);
  }

  @override
  Widget build(BuildContext context) {
    return Stack(
      children: [
        if (!_ended) Positioned.fill(child: _webView()),
        if (_failed)
          Positioned.fill(
            child: _LoadFailed(text: widget.failedText, onRetry: _retry),
          ),
      ],
    );
  }

  Widget _webView() {
    return InAppWebView(
      key: const ValueKey('proxied-web-view'),
      initialUrlRequest: URLRequest(
        url: WebUri(_warm ? widget.url : proxiedPageWarmUpUrl),
      ),
      initialSettings: _settings,
      initialUserScripts: _userScripts,
      onWebViewCreated: (controller) {
        _controller = controller;
        unawaited(_process.opened(controller));
      },
      onLoadStop: (_, url) => _warmed(url),
      onReceivedError: (_, request, error) {
        if (!(request.isForMainFrame ?? true)) return;
        final wasWarm = _warm;
        _warmed(request.url);
        final interrupted =
            error.type == WebResourceErrorType.CANCELLED ||
            error.type ==
                WebResourceErrorType.FRAME_LOAD_INTERRUPTED_BY_POLICY_CHANGE;
        if (wasWarm && !interrupted) _pageFailed(request.url);
      },
      shouldOverrideUrlLoading: (_, action) async {
        final url = action.request.url;
        if (url == null) return NavigationActionPolicy.CANCEL;
        if (!_warm && url.host == proxiedPageWarmUpHost) {
          return NavigationActionPolicy.ALLOW;
        }
        return widget.mayNavigate(url, mainFrame: action.isForMainFrame)
            ? NavigationActionPolicy.ALLOW
            : NavigationActionPolicy.CANCEL;
      },
      onCreateWindow: (_, _) async => false,
      onRenderProcessGone: (_, _) => _processEnded(),
      onDownloadStarting: (_, _) async => DownloadStartResponse(
        handled: true,
        action: DownloadStartResponseAction.CANCEL,
      ),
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
      onReceivedHttpAuthRequest: (_, challenge) async {
        final space = challenge.protectionSpace;
        final proxy = proxiedPageAnswersChallenge(
          host: space.host,
          realm: space.realm,
          previousFailures: challenge.previousFailureCount,
          proxy: widget.proxy,
        );
        return proxy
            ? HttpAuthResponse(
                username: widget.proxy.username,
                password: widget.proxy.password,
                action: HttpAuthResponseAction.PROCEED,
              )
            : HttpAuthResponse(action: HttpAuthResponseAction.CANCEL);
      },
    );
  }
}

class _LoadFailed extends StatelessWidget {
  const _LoadFailed({required this.text, required this.onRetry});

  final String text;
  final VoidCallback onRetry;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return ColoredBox(
      key: const ValueKey('proxied-page-load-failed'),
      color: theme.colorScheme.surface,
      child: Align(
        alignment: Alignment.topLeft,
        child: Padding(
          padding: const EdgeInsets.symmetric(
            horizontal: AppDimens.padding16,
            vertical: AppDimens.padding8,
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            mainAxisSize: MainAxisSize.min,
            children: [
              Semantics(
                liveRegion: true,
                child: Text(text, style: theme.textTheme.bodyMedium),
              ),
              CanopyButton(
                label: 'Try again',
                semanticsLabel: 'Try again to load the page',
                variant: CanopyButtonVariant.inline,
                onPressed: onRetry,
              ),
            ],
          ),
        ),
      ),
    );
  }
}
