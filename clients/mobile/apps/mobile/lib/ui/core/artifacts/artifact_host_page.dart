import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_inappwebview/flutter_inappwebview.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/web_page_routes.dart';

enum ArtifactNetwork {
  cdn('assets/artifact_host/cdn.html'),
  web('assets/artifact_host/web.html');

  const ArtifactNetwork(this.asset);

  final String asset;

  static const _cdnHosts = {
    'cdn.jsdelivr.net',
    'unpkg.com',
    'cdnjs.cloudflare.com',
  };

  Set<String>? get hosts => this == cdn ? _cdnHosts : null;

  WebPageRoute get route => switch (hosts) {
    final hosts? => HostsWebPageRoute(hosts),
    null => const OpenWebPageRoute(),
  };

  List<ContentBlocker>? get contentBlockers => switch (hosts) {
    final hosts? => [
      _rule('.*', ContentBlockerActionType.BLOCK),
      for (final allowed in [
        '^about:',
        '^data:',
        '^blob:',
        for (final host in hosts) '^https://${RegExp.escape(host)}/',
      ])
        _rule(allowed, ContentBlockerActionType.IGNORE_PREVIOUS_RULES),
    ],
    null => null,
  };

  static ContentBlocker _rule(
    String urlFilter,
    ContentBlockerActionType type,
  ) => ContentBlocker(
    trigger: ContentBlockerTrigger(urlFilter: urlFilter),
    action: ContentBlockerAction(type: type),
  );

  bool allowsRequest(Uri url) => switch (url.scheme) {
    'about' || 'data' || 'blob' => true,
    'https' => hosts?.contains(url.host) ?? true,
    _ => false,
  };
}

bool artifactMayNavigate(Uri? url, {required bool mainFrame}) =>
    url != null &&
    url.scheme == 'about' &&
    (url.path == 'blank' || (!mainFrame && url.path == 'srcdoc'));

enum ArtifactPhase {
  loading,
  ready,
  unresponsive,
  navigated;

  bool get failed => this == unresponsive || this == navigated;
}

typedef ArtifactScroll = ({String fragment, int key});

sealed class ArtifactRequest {
  const ArtifactRequest();
}

final class ArtifactLinkRequest extends ArtifactRequest {
  const ArtifactLinkRequest(this.url);
  final String url;
}

final class ArtifactPageRequest extends ArtifactRequest {
  const ArtifactPageRequest(this.href);
  final String href;
}

final class ArtifactHostState {
  const ArtifactHostState({required this.phase, this.height, this.request});

  final ArtifactPhase phase;
  final double? height;
  final ArtifactRequest? request;

  static ArtifactHostState? parse(Object? value) {
    if (value is! String) return null;
    final Object? json = jsonDecode(value);
    if (json is! Map<String, dynamic>) return null;
    final height = json['height'];
    return ArtifactHostState(
      phase: switch (json['phase']) {
        'ready' => ArtifactPhase.ready,
        'unresponsive' => ArtifactPhase.unresponsive,
        'navigated' => ArtifactPhase.navigated,
        _ => ArtifactPhase.loading,
      },
      height: height is num && height.isFinite && height > 0
          ? height.toDouble()
          : null,
      request: switch (json['request']) {
        {'kind': 'link', 'url': final String url} => ArtifactLinkRequest(url),
        {'kind': 'navigate', 'href': final String href} => ArtifactPageRequest(
          href,
        ),
        _ => null,
      },
    );
  }
}

Map<String, Object> artifactTheme(BuildContext context) {
  final colors = AppColors.of(context).values;
  return {
    'appearance': Theme.of(context).brightness == Brightness.dark
        ? 'dark'
        : 'light',
    'variables': {
      for (final MapEntry(:key, :value) in colors.entries)
        '--$key': _css(value),
    },
  };
}

String _css(Color color) {
  int channel(double value) => (value * 255).round();
  return 'rgba(${channel(color.r)}, ${channel(color.g)}, ${channel(color.b)}, '
      '${color.a.toStringAsFixed(3)})';
}
