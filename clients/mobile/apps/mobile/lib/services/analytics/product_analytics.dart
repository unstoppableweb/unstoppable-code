abstract interface class ProductAnalytics {
  void capture(String event, Map<String, Object> properties);
}

final class NoopProductAnalytics implements ProductAnalytics {
  const NoopProductAnalytics();

  @override
  void capture(String event, Map<String, Object> properties) {}
}

final class AppProductAnalytics implements ProductAnalytics {
  AppProductAnalytics({required this._isAllowed});

  final bool Function() _isAllowed;

  ProductAnalytics delegate = const NoopProductAnalytics();

  @override
  void capture(String event, Map<String, Object> properties) {
    if (!_isAllowed()) return;
    delegate.capture(event, properties);
  }
}

final class ProductAnalyticsConfig {
  const ProductAnalyticsConfig({
    required this.enabled,
    required this.projectKey,
    required this.host,
  });

  static const String defaultHost = 'https://us.i.posthog.com';

  final bool enabled;
  final String projectKey;
  final String host;

  String get resolvedHost => host.trim().isEmpty ? defaultHost : host.trim();

  bool canStart({required bool hasAuthApiConfig}) =>
      enabled && projectKey.trim().isNotEmpty && hasAuthApiConfig;
}
