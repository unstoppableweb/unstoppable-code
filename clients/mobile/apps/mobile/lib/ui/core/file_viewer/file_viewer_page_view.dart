import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter_inappwebview/flutter_inappwebview.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/ui/core/external_links.dart';
import 'package:mobile/ui/core/file_viewer/file_viewer_page.dart';
import 'package:mobile/ui/core/file_viewer/file_viewer_view_model.dart';
import 'package:mobile/ui/core/web_page_process.dart';
import 'package:mobile/ui/core/widgets/state_message_view.dart';

class FileViewerPageView extends StatefulWidget {
  const FileViewerPageView({super.key, required this.file});

  final FileViewerViewModel file;

  @override
  State<FileViewerPageView> createState() => _FileViewerPageViewState();
}

class _FileViewerPageViewState extends State<FileViewerPageView> {
  static final _intercepts = defaultTargetPlatform == TargetPlatform.android;

  final _process = WebPageProcess();
  bool _ended = false;

  late final FileViewerPageOrigin _origin = _intercepts
      ? FileViewerPageOrigin.interceptedHttps(fileViewerPageId())
      : FileViewerPageOrigin.customScheme(fileViewerPageId());

  late final _settings = InAppWebViewSettings(
    resourceCustomSchemes: _intercepts
        ? const []
        : [FileViewerPageOrigin.customSchemeName],
    useShouldInterceptRequest: _intercepts,
    useShouldOverrideUrlLoading: true,
    incognito: true,
    cacheEnabled: false,
    javaScriptEnabled: false,
    javaScriptBridgeEnabled: false,
    contentBlockers: _intercepts
        ? const []
        : [
            for (final pattern in const ['^https?:', '^wss?:', '^ftp:'])
              ContentBlocker(
                trigger: ContentBlockerTrigger(urlFilter: pattern),
                action: ContentBlockerAction(
                  type: ContentBlockerActionType.BLOCK,
                ),
              ),
          ],
    javaScriptCanOpenWindowsAutomatically: false,
    supportMultipleWindows: false,
    allowFileAccess: false,
    allowContentAccess: false,
    allowFileAccessFromFileURLs: false,
    allowUniversalAccessFromFileURLs: false,
    geolocationEnabled: false,
    mediaPlaybackRequiresUserGesture: true,
    thirdPartyCookiesEnabled: false,
    allowsLinkPreview: false,
  );

  Future<({Uint8List? bytes, String type})> _asset(Uri url) async {
    final path = _origin.path(url);
    if (path == null || !fileViewerPageMayRead(path)) {
      return (bytes: null, type: 'text/plain');
    }
    final type = fileViewerMediaType(path);
    final bytes = await widget.file.readPageAsset(path);
    if (bytes == null || type != 'text/html') return (bytes: bytes, type: type);
    final html = utf8.decode(bytes, allowMalformed: true);
    return (
      bytes: utf8.encode(fileViewerPageDocument(html, _origin)),
      type: type,
    );
  }

  Future<CustomSchemeResponse?> _customScheme(
    WebResourceRequest request,
  ) async {
    final asset = await _asset(request.url);
    return CustomSchemeResponse(
      data: asset.bytes ?? Uint8List(0),
      contentType: asset.type,
    );
  }

  Future<WebResourceResponse?> _intercept(WebResourceRequest request) async {
    if (!_origin.owns(request.url)) {
      return WebResourceResponse(
        data: Uint8List(0),
        contentType: 'text/plain',
        statusCode: 403,
        reasonPhrase: 'Forbidden',
      );
    }
    final asset = await _asset(request.url);
    final found = asset.bytes != null;
    return WebResourceResponse(
      data: asset.bytes ?? Uint8List(0),
      contentType: asset.type,
      statusCode: found ? 200 : 404,
      reasonPhrase: found ? 'OK' : 'Not Found',
    );
  }

  NavigationActionPolicy _navigate(
    Uri? url, {
    required bool mainFrame,
    required bool userInitiated,
  }) {
    if (url == null) return NavigationActionPolicy.CANCEL;
    switch (fileViewerNavigation(
      _origin,
      url,
      mainFrame: mainFrame,
      userInitiated: userInitiated,
    )) {
      case FileViewerNavigation.allow:
        return NavigationActionPolicy.ALLOW;
      case FileViewerNavigation.openExternally:
        unawaited(openExternalUrl(url.toString()));
        return NavigationActionPolicy.CANCEL;
      case FileViewerNavigation.block:
        return NavigationActionPolicy.CANCEL;
    }
  }

  static bool _tapped(NavigationAction action) =>
      action.hasGesture == true ||
      action.navigationType == NavigationType.LINK_ACTIVATED;

  @override
  void dispose() {
    unawaited(_process.closed());
    super.dispose();
  }

  void _processEnded() {
    if (!mounted) return;
    setState(() => _ended = true);
    WidgetsBinding.instance.addPostFrameCallback(
      (_) => unawaited(_process.closed()),
    );
  }

  @override
  Widget build(BuildContext context) {
    final path = widget.file.path;
    if (path == null) return const SizedBox.shrink();
    if (_ended) {
      return StateMessageView(
        glyph: CanopyGlyph.fileText,
        title: "Couldn't show this page",
        retryLabel: 'Try again',
        onRetry: () async => setState(() => _ended = false),
      );
    }
    return InAppWebView(
      key: const ValueKey('file-viewer-page'),
      initialUrlRequest: URLRequest(url: WebUri.uri(_origin.url(path))),
      initialSettings: _settings,
      onWebViewCreated: (controller) => unawaited(_process.opened(controller)),
      onRenderProcessGone: (_, _) => _processEnded(),
      onLoadResourceWithCustomScheme: _intercepts
          ? null
          : (_, request) => _customScheme(request),
      shouldInterceptRequest: _intercepts
          ? (_, request) => _intercept(request)
          : null,
      shouldOverrideUrlLoading: (_, action) async => _navigate(
        action.request.url,
        mainFrame: action.isForMainFrame,
        userInitiated: _tapped(action),
      ),
      onCreateWindow: (_, action) async {
        _navigate(
          action.request.url,
          mainFrame: true,
          userInitiated: _tapped(action),
        );
        return false;
      },
      onPermissionRequest: (_, request) async => PermissionResponse(
        resources: request.resources,
        action: PermissionResponseAction.DENY,
      ),
    );
  }
}
