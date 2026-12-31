import 'package:mobile/services/analytics/product_analytics.dart';

abstract final class AppOpenEvents {
  static const String sessionStart = 'app:session_start';
}

abstract final class AppOpenProperties {
  static const String isFirstOpen = 'is_first_open';
}

final class AppOpenReporter {
  AppOpenReporter({
    required this._analytics,
    required Future<bool> isFirstLaunch,
  }) : _isFirstLaunch = isFirstLaunch.then<bool?>(
         (value) => value,
         onError: (Object _) => null,
       );

  final ProductAnalytics _analytics;
  final Future<bool?> _isFirstLaunch;
  bool _reported = false;

  Future<void> reportOnce() async {
    if (_reported) return;
    _reported = true;
    final isFirstOpen = await _isFirstLaunch;
    _analytics.capture(AppOpenEvents.sessionStart, {
      AppOpenProperties.isFirstOpen: ?isFirstOpen,
    });
  }
}
