import 'package:flutter/foundation.dart';
import 'package:mobile/brand/brand.g.dart';
import 'package:mobile/config/api_environment.dart';
import 'package:mobile/config/demo_mode.dart';
import 'package:mobile/data/services/browser_capabilities.dart';

abstract final class AppConfig {
  static const String mobileOAuthAppLinkPath = '/api/mobile/oauth-app-callback';
  static const Set<String> _mobileOAuthAppLinkHosts = {
    'app.unstoppable.ai',
    'code.ud-staging.com',
  };

  static ApiEnvironmentController _environmentController =
      ApiEnvironmentController(
        productionBaseUrl: Brand.productionApiBaseUrl,
        stagingBaseUrl: Brand.stagingApiBaseUrl,
        initialEnvironment: kDebugMode
            ? ApiEnvironment.staging
            : ApiEnvironment.production,
        preferenceStore: InMemoryApiEnvironmentPreferenceStore(),
      );

  static Future<void> initialize() async {
    try {
      _environmentController = await ApiEnvironmentController.load(
        productionBaseUrl: Brand.productionApiBaseUrl,
        stagingBaseUrl: Brand.stagingApiBaseUrl,
        defaultEnvironment: kDebugMode
            ? ApiEnvironment.staging
            : ApiEnvironment.production,
      );
    } catch (_) {
      _environmentController = ApiEnvironmentController(
        productionBaseUrl: Brand.productionApiBaseUrl,
        stagingBaseUrl: Brand.stagingApiBaseUrl,
        initialEnvironment: kDebugMode
            ? ApiEnvironment.staging
            : ApiEnvironment.production,
        preferenceStore: InMemoryApiEnvironmentPreferenceStore(),
      );
    }
  }

  @visibleForTesting
  static void configureEnvironmentController(
    ApiEnvironmentController controller,
  ) {
    _environmentController = controller;
  }

  static ValueListenable<ApiEnvironment> get environmentListenable =>
      _environmentController;

  static ApiEnvironment get environment => _environmentController.value;

  static bool get isStaging => environment == ApiEnvironment.staging;

  static bool isEnvironmentAvailable(ApiEnvironment environment) =>
      _environmentController.isAvailable(environment);

  static bool get usesStagingServer => !DemoMode.enabled.value && isStaging;

  static Future<void> selectEnvironment(ApiEnvironment environment) =>
      _environmentController.select(environment);

  static String get apiBaseUrl =>
      DemoMode.enabled.value ? '' : _environmentController.activeBaseUrl;

  static bool get hasAuthApiConfig =>
      apiBaseUrl.isNotEmpty && !DemoMode.enabled.value;

  static Future<String> resolveOauthCallbackUrl(
    BrowserCapabilities capabilities, {
    TargetPlatform? platform,
    bool? releaseMode,
  }) async {
    final resolvedPlatform = platform ?? defaultTargetPlatform;
    final resolvedReleaseMode = releaseMode ?? kReleaseMode;
    final couldClaimAppLink =
        resolvedPlatform == TargetPlatform.android && resolvedReleaseMode;
    return oauthCallbackUrlFor(
      platform: resolvedPlatform,
      releaseMode: resolvedReleaseMode,
      authTabSupported:
          couldClaimAppLink &&
          await capabilities.supportsHttpsAuthTabRedirect(),
    );
  }

  @visibleForTesting
  static String oauthCallbackUrlFor({
    required TargetPlatform platform,
    required bool releaseMode,
    required bool authTabSupported,
    String? apiBaseUrlOverride,
  }) {
    final baseUrl = apiBaseUrlOverride ?? apiBaseUrl;
    final baseUri = Uri.tryParse(baseUrl);
    if (platform == TargetPlatform.android &&
        releaseMode &&
        authTabSupported &&
        baseUri != null &&
        baseUri.scheme == 'https' &&
        !baseUri.hasPort &&
        _mobileOAuthAppLinkHosts.contains(baseUri.host)) {
      return Uri.https(baseUri.host, mobileOAuthAppLinkPath).toString();
    }
    return Brand.oauthCallbackUrl;
  }
}
