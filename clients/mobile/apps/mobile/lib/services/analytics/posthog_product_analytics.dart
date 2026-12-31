import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:mobile/services/analytics/app_rating_events.dart';
import 'package:mobile/services/analytics/product_analytics.dart';
import 'package:mobile/services/app_build_info.dart';
import 'package:posthog_flutter/posthog_flutter.dart';

final class PostHogProductAnalytics implements ProductAnalytics {
  PostHogProductAnalytics._(this._buildInfo, this._isStaging);

  final Future<AppBuildInfo?> _buildInfo;

  final bool Function() _isStaging;

  static PostHogConfig sdkConfig(ProductAnalyticsConfig config) =>
      PostHogConfig(config.projectKey)
        ..host = config.resolvedHost
        ..captureApplicationLifecycleEvents = false
        ..sessionReplay = false
        ..surveys = false
        ..preloadFeatureFlags = false
        ..sendFeatureFlagEvents = false
        ..capturePushNotificationSubscriptions = false
        ..capturePushNotificationOpened = false
        ..personProfiles = PostHogPersonProfiles.never
        ..rageClickConfig.enabled = false;

  static Future<PostHogProductAnalytics> start(
    ProductAnalyticsConfig config, {
    required bool Function() isStaging,
  }) async {
    await Posthog().setup(sdkConfig(config));
    return PostHogProductAnalytics._(
      AppBuildInfo.load().then<AppBuildInfo?>(
        (info) => info,
        onError: (Object _) => null,
      ),
      isStaging,
    );
  }

  @visibleForTesting
  static Map<String, Object> eventProperties(
    Map<String, Object> properties,
    AppBuildInfo? info, {
    required bool isStaging,
  }) => {
    ...properties,
    if (info != null) ...{
      AppRatingProperties.platformName: info.platform,
      AppRatingProperties.appVersion: info.version,
      AppRatingProperties.appBuildNumber: info.buildNumber,
    },
    AppRatingProperties.geoipDisable: true,
    AppRatingProperties.isStaging: isStaging,
  };

  @override
  void capture(String event, Map<String, Object> properties) {
    unawaited(_send(event, properties));
  }

  Future<void> setEnabled(bool enabled) async {
    try {
      if (enabled) {
        await Posthog().enable();
      } else {
        await Posthog().disable();
      }
    } catch (error) {
      debugPrint('PostHog enable/disable failed: $error');
    }
  }

  Future<void> _send(String event, Map<String, Object> properties) async {
    try {
      final info = await _buildInfo;
      await Posthog().capture(
        eventName: event,
        properties: eventProperties(properties, info, isStaging: _isStaging()),
      );
    } catch (error) {
      debugPrint('PostHog capture failed: $error');
    }
  }
}
