import 'dart:async';
import 'dart:io';

import 'package:mobile/app/artifacts_binding.dart';
import 'package:mobile/app/computer_connect_scope.dart';
import 'package:mobile/app/computer_connect_transport.dart';
import 'package:mobile/app/computer_connect_runtime.dart';

import 'package:firebase_core/firebase_core.dart';
import 'package:firebase_crashlytics/firebase_crashlytics.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:provider/provider.dart';
import 'package:provider/single_child_widget.dart';
import 'package:mobile/app/desktop_app_prompt_binding.dart';
import 'package:mobile/app/hosted_analytics_binding.dart';
import 'package:mobile/ui/core/desktop_app_link.dart';
import 'package:mobile/ui/features/desktop_app/views/desktop_app_prompt_sheet.dart';
import 'package:mobile/brand/brand.g.dart';
import 'package:mobile/config/api_environment.dart';
import 'package:mobile/config/app_config.dart';
import 'package:mobile/config/demo_mode.dart';
import 'package:mobile/ui/core/layout/fold_safe_area.dart';
import 'package:mobile/ui/core/layout/ios_fold_region_scope.dart';
import 'package:mobile/data/models/account_organizations.dart';
import 'package:mobile/data/models/model_picker_tab_store.dart';
import 'package:mobile/data/models/workspace_context.dart';
import 'package:mobile/data/services/model_picker_tab_preference_store.dart';

import 'package:mobile/data/models/device_registration.dart';
import 'package:mobile/data/repositories/api_keys_repository.dart';
import 'package:mobile/data/repositories/auth_repository.dart';
import 'package:mobile/data/repositories/auth_sources_repository.dart';
import 'package:mobile/data/repositories/device_repository.dart';
import 'package:mobile/data/repositories/feed_repository.dart';
import 'package:mobile/data/repositories/feedback_report_repository.dart';
import 'package:mobile/data/repositories/incoming_invitations_repository.dart';
import 'package:mobile/data/repositories/member_detail_repository.dart';
import 'package:mobile/data/repositories/members_repository.dart';
import 'package:mobile/data/repositories/notification_preferences_repository.dart';
import 'package:mobile/data/repositories/org_settings_repository.dart';
import 'package:mobile/data/repositories/org_repository.dart';
import 'package:mobile/data/repositories/profile_repository.dart';
import 'package:mobile/data/repositories/stats_repository.dart';
import 'package:mobile/data/repositories/sub_teams_repository.dart';
import 'package:mobile/data/repositories/two_factor_repository.dart';
import 'package:mobile/data/services/account_api_service.dart';
import 'package:mobile/data/services/api_client.dart';
import 'package:mobile/data/services/api_keys_api_service.dart';
import 'package:mobile/data/services/org_api_service.dart';
import 'package:mobile/data/services/auth_api_service.dart';
import 'package:mobile/data/services/auth_sources_api_service.dart';
import 'package:mobile/data/services/device_api_service.dart';
import 'package:mobile/data/services/feed_api_service.dart';
import 'package:mobile/data/services/feedback_report_api_service.dart';
import 'package:mobile/data/services/install_beacon_service.dart';
import 'package:mobile/data/services/firebase_push_messaging.dart';
import 'package:mobile/data/services/member_detail_api_service.dart';
import 'package:mobile/data/services/members_api_service.dart';
import 'package:mobile/data/services/notification_preferences_api_service.dart';
import 'package:mobile/data/services/oauth_authenticator.dart';
import 'package:mobile/data/services/org_settings_api_service.dart';
import 'package:mobile/data/services/profile_api_service.dart';
import 'package:mobile/data/services/push_messaging.dart';
import 'package:mobile/services/link_sharer.dart';
import 'package:mobile/ui/core/external_links.dart';
import 'package:mobile/ui/features/desktop_app/view_models/desktop_app_prompt_controller.dart';
import 'package:mobile/data/services/satisfaction_prompt_store.dart';
import 'package:mobile/data/services/rust_auth_http_client.dart';
import 'package:mobile/data/services/session_failure_classifier.dart';
import 'package:mobile/data/services/session_store.dart';
import 'package:mobile/data/services/stats_api_service.dart';
import 'package:mobile/data/services/sub_teams_api_service.dart';
import 'package:mobile/data/services/two_factor_api_service.dart';
import 'package:mobile/data/services/theme_preference_store.dart';
import 'package:mobile/data/services/legacy_home_target_cleanup.dart';
import 'package:mobile/data/services/usage_data_preference_store.dart';
import 'package:mobile/data/services/workspace_context_store.dart';
import 'package:mobile/services/analytics/app_open_reporter.dart';
import 'package:mobile/hosted/hosted_analytics.dart';
import 'package:mobile/services/analytics/hosted_analytics.dart';
import 'package:mobile/services/analytics/posthog_product_analytics.dart';
import 'package:mobile/services/analytics/product_analytics.dart';
import 'package:mobile/services/app_build_info.dart';
import 'package:mobile/services/crash_reporting.dart';
import 'package:mobile/services/handled_error_reporter.dart';
import 'package:mobile/services/push_message_coordinator.dart';
import 'package:mobile/services/push_service.dart';
import 'package:mobile/services/remote_transcript_cache_directory.dart';
import 'package:mobile/services/satisfaction/satisfaction_policy.dart';
import 'package:mobile/services/store_review_launcher.dart';
import 'package:mobile/ui/core/font_licenses.dart';
import 'package:mobile/ui/core/launch_view.dart';
import 'package:mobile/ui/core/app_route_observer.dart';
import 'package:mobile/ui/core/theme.dart';
import 'package:mobile/ui/core/theme_controller.dart';
import 'package:mobile/ui/core/usage_data_controller.dart';
import 'package:mobile/ui/features/account/view_models/api_keys_view_model.dart';
import 'package:mobile/ui/features/account/view_models/auth_sources_view_model.dart';
import 'package:mobile/ui/features/account/view_models/profile_view_model.dart';
import 'package:mobile/ui/features/account/view_models/two_factor_view_model.dart';
import 'package:mobile/ui/features/auth/view_models/auth_view_model.dart';
import 'package:mobile/ui/features/auth/workspace_context_provider.dart';
import 'package:mobile/ui/features/account/views/guest_account_screen.dart';
import 'package:mobile/ui/features/auth/views/guest_sign_in_screen.dart';
import 'package:mobile/ui/features/auth/views/sign_in_screen.dart';
import 'package:mobile/ui/features/auth/views/session_recovery_screen.dart';
import 'package:mobile/ui/features/auth/views/two_factor_screen.dart';
import 'package:mobile/ui/features/feed/view_models/feed_view_model.dart';
import 'package:mobile/ui/features/home/authenticated_shell.dart';
import 'package:mobile/ui/features/home/home_tab.dart';
import 'package:mobile/ui/features/home/home_tab_controller.dart';
import 'package:mobile/ui/features/home/views/home_shell.dart';
import 'package:mobile/ui/features/members/view_models/incoming_invitations_view_model.dart';
import 'package:mobile/ui/features/members/view_models/members_view_model.dart';
import 'package:mobile/ui/features/organizations/view_models/org_settings_view_model.dart';
import 'package:mobile/ui/features/organizations/view_models/org_view_model.dart';
import 'package:mobile/app/push_tap_binding.dart';
import 'package:mobile/app/turn_feedback_scope.dart';
import 'package:mobile/app/secure_storage_reload.dart';
import 'package:mobile/app/session_failure_reports.dart';
import 'package:mobile/app/sign_out_cleanup.dart';
import 'package:mobile/ui/features/satisfaction/view_models/satisfaction_prompt_controller.dart';
import 'package:mobile/ui/features/settings/view_models/notifications_view_model.dart';
import 'package:mobile/ui/features/stats/view_models/stats_view_model.dart';
import 'package:mobile/ui/features/sub_teams/view_models/sub_teams_view_model.dart';

final SessionStore _sessionStore = SecureSessionStore(
  reloadStorage: reloadSecureStorage,
);

String? _clientVersion;
final ApiClient _apiClient = ApiClient.withBaseUrlProvider(
  baseUrlProvider: () => AppConfig.apiBaseUrl,
  defaultHeaders: const {'Content-Type': 'application/json'},
  tokenProvider: () => _sessionStore.currentToken,
  twoFactorProofProvider: () => _sessionStore.currentTwoFactorProof,
  clientVersionProvider: () => _clientVersion,
);

HttpAuthRepository _buildHttpAuthRepository(
  RustAuthHttpClient transport,
  SessionFailureReporter onSessionFailure,
) {
  return HttpAuthRepository(
    service: AuthApiService(apiClient: _apiClient.withHttpClient(transport)),
    sessionStore: _sessionStore,
    oauthAuthenticator: const WebAuthOAuthenticator(),
    onSessionFailure: onSessionFailure,
  );
}

Future<AccountOrganizations> _loadOrganizations() async {
  if (!AppConfig.hasAuthApiConfig) return const AccountOrganizations();
  return AccountApiService(apiClient: _apiClient).listOrganizations();
}

FeedRepository _buildFeedRepository(String? orgId) {
  if (AppConfig.hasAuthApiConfig && orgId != null) {
    final service = FeedApiService(apiClient: _apiClient);
    return HttpFeedRepository(
      service: service,
      orgId: orgId,
      readSharingStatus: service.fetchSharingStatus,
    );
  }
  return MockFeedRepository();
}

FeedRepository _buildPersonalFeedRepository(String orgId) {
  if (AppConfig.hasAuthApiConfig) {
    return HttpFeedRepository(
      service: FeedApiService(apiClient: _apiClient),
      orgId: orgId,
      readSharingStatus: noFeedSharingStatus,
    );
  }
  return MockFeedRepository();
}

StatsRepository _buildStatsRepository(String? orgId) {
  if (AppConfig.hasAuthApiConfig && orgId != null) {
    return HttpStatsRepository(
      service: StatsApiService(apiClient: _apiClient),
      orgId: orgId,
    );
  }
  return MockStatsRepository();
}

MembersRepository _buildMembersRepository(String? orgId) {
  if (AppConfig.hasAuthApiConfig && orgId != null) {
    return HttpMembersRepository(
      service: MembersApiService(apiClient: _apiClient),
      orgId: orgId,
    );
  }
  return MockMembersRepository();
}

OrgSettingsRepository _buildOrgSettingsRepository(String? orgId) {
  if (AppConfig.hasAuthApiConfig && orgId != null) {
    return HttpOrgSettingsRepository(
      service: OrgSettingsApiService(apiClient: _apiClient),
      orgId: orgId,
    );
  }
  return MockOrgSettingsRepository();
}

MemberDetailRepository buildMemberDetailRepository({
  required String orgId,
  required String memberId,
}) {
  if (AppConfig.hasAuthApiConfig) {
    return HttpMemberDetailRepository(
      service: MemberDetailApiService(apiClient: _apiClient),
      orgId: orgId,
      memberId: memberId,
    );
  }
  return MockMemberDetailRepository();
}

SubTeamsRepository _buildSubTeamsRepository(String? orgId) {
  if (AppConfig.hasAuthApiConfig && orgId != null) {
    return HttpSubTeamsRepository(
      subTeamsService: SubTeamsApiService(apiClient: _apiClient),
      membersService: MembersApiService(apiClient: _apiClient),
      orgId: orgId,
    );
  }
  return MockSubTeamsRepository();
}

ApiKeysRepository _buildApiKeysRepository() {
  if (AppConfig.hasAuthApiConfig) {
    return HttpApiKeysRepository(
      service: ApiKeysApiService(apiClient: _apiClient),
    );
  }
  return MockApiKeysRepository();
}

AuthSourcesRepository _buildAuthSourcesRepository() {
  if (AppConfig.hasAuthApiConfig) {
    return HttpAuthSourcesRepository(
      service: AuthSourcesApiService(apiClient: _apiClient),
    );
  }
  return MockAuthSourcesRepository();
}

ProfileRepository _buildProfileRepository() {
  if (AppConfig.hasAuthApiConfig) {
    return HttpProfileRepository(
      service: ProfileApiService(apiClient: _apiClient),
    );
  }
  return MockProfileRepository();
}

TwoFactorRepository _buildTwoFactorRepository() {
  if (AppConfig.hasAuthApiConfig) {
    return HttpTwoFactorRepository(
      service: TwoFactorApiService(apiClient: _apiClient),
    );
  }
  return MockTwoFactorRepository();
}

OrgRepository _buildOrgRepository() {
  if (AppConfig.hasAuthApiConfig) {
    return HttpOrgRepository(service: OrgApiService(apiClient: _apiClient));
  }
  return MockOrgRepository();
}

FeedbackReportRepository _buildFeedbackReportRepository() =>
    LiveConfigFeedbackReportRepository(
      isConfigured: () => AppConfig.hasAuthApiConfig,
      http: HttpFeedbackReportRepository(
        service: FeedbackReportApiService(apiClient: _apiClient),
      ),
      mock: MockFeedbackReportRepository(),
    );

final FeedbackReportRepository _feedbackReportRepository =
    _buildFeedbackReportRepository();

IncomingInvitationsRepository _buildIncomingInvitationsRepository() {
  if (AppConfig.hasAuthApiConfig) {
    return HttpIncomingInvitationsRepository(
      service: MembersApiService(apiClient: _apiClient),
    );
  }
  return MockIncomingInvitationsRepository();
}

DeviceRepository _buildDeviceRepository() {
  if (AppConfig.hasAuthApiConfig) {
    return HttpDeviceRepository(
      service: DeviceApiService(apiClient: _apiClient),
    );
  }
  return MockDeviceRepository();
}

NotificationPreferencesRepository _buildNotificationPreferencesRepository() {
  if (AppConfig.hasAuthApiConfig) {
    return HttpNotificationPreferencesRepository(
      service: NotificationPreferencesApiService(apiClient: _apiClient),
    );
  }
  return MockNotificationPreferencesRepository();
}

final PushMessaging _pushMessaging = AppConfig.hasAuthApiConfig
    ? const FirebasePushMessaging()
    : FakePushMessaging();

final PushService _pushService = PushService(
  messaging: _pushMessaging,
  deviceRepository: _buildDeviceRepository(),
  platform: Platform.isIOS ? DevicePlatform.ios : DevicePlatform.android,
  isPushConfigured: () => AppConfig.hasAuthApiConfig,
);

final PushMessageCoordinator _pushMessageCoordinator = PushMessageCoordinator(
  messaging: _pushMessaging,
);

final NotificationsViewModel _notificationsViewModel = NotificationsViewModel(
  repository: _buildNotificationPreferencesRepository(),
  isConfigured: () => AppConfig.hasAuthApiConfig,
);

final UsageDataController _usageDataController = UsageDataController(
  store: SharedPrefsUsageDataPreferenceStore(),
);

final AppProductAnalytics _productAnalytics = AppProductAnalytics(
  isAllowed: () =>
      AppConfig.hasAuthApiConfig && _usageDataController.analyticsEnabled,
);

final SatisfactionPromptController _satisfactionPromptController =
    SatisfactionPromptController(
      store: SharedPrefsSatisfactionPromptStore(),
      analytics: _productAnalytics,
      reviewLauncher: InAppReviewLauncher(),
      isActive: () => AppConfig.hasAuthApiConfig,
      thresholds: () => AppConfig.isStaging
          ? SatisfactionThresholds.verification
          : SatisfactionThresholds.production,
    );

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  registerBundledFontLicenses();
  final launchMarkReady = LaunchView.precacheMark();
  await AppConfig.initialize();
  await _usageDataController.load();

  CrashReporter? crashReporter;
  try {
    await Firebase.initializeApp();
    final crashlytics = FirebaseCrashlytics.instance;
    var crashReportsApplied = Future<void>.value();
    Future<void> applyCrashReports(bool enabled) {
      final choiceKnown = _usageDataController.crashReportsChoiceKnown;
      final applied = crashReportsApplied.then((_) async {
        await crashlytics.setCrashlyticsCollectionEnabled(enabled);
        if (!enabled && choiceKnown) {
          await crashlytics.deleteUnsentReports();
        }
      });
      crashReportsApplied = applied.catchError((Object _) {});
      return applied;
    }

    try {
      await applyCrashReports(_usageDataController.crashReportsEnabled);
    } catch (error) {
      debugPrint('Crashlytics collection setting failed: $error');
    }
    _usageDataController.onCrashReportsChanged = (enabled) => unawaited(
      applyCrashReports(enabled).catchError(
        (Object error) =>
            debugPrint('Crashlytics collection setting failed: $error'),
      ),
    );
    final reporter = GatedCrashReporter(
      FirebaseCrashReporter(crashlytics: crashlytics),
      isEnabled: () => _usageDataController.crashReportsEnabled,
    );
    installCrashHandlers(reporter: reporter);
    crashReporter = reporter;
  } catch (error) {
    debugPrint('Firebase.initializeApp failed, continuing without it: $error');
  }
  unawaited(
    AppBuildInfo.load().then<void>(
      (info) {
        _clientVersion = info.appVersion;
      },
      onError: (Object error) {
        debugPrint('Client version unavailable, omitting its header: $error');
      },
    ),
  );
  final installBeacon = InstallBeaconService(
    baseUrlProvider: () => AppConfig.apiBaseUrl,
  );
  final appOpenReporter = AppOpenReporter(
    analytics: _productAnalytics,
    isFirstLaunch: installBeacon.isFirstLaunch(),
  );
  unawaited(installBeacon.reportFirstLaunchIfNeeded());
  const analyticsConfig = ProductAnalyticsConfig(
    enabled: Brand.posthogEnabled,
    projectKey: Brand.posthogProjectKey,
    host: Brand.posthogHost,
  );
  if (analyticsConfig.canStart(hasAuthApiConfig: AppConfig.hasAuthApiConfig)) {
    unawaited(
      PostHogProductAnalytics.start(
        analyticsConfig,
        isStaging: () => AppConfig.isStaging,
      ).then(
        (analytics) async {
          _productAnalytics.delegate = analytics;
          _usageDataController.onAnalyticsChanged = (enabled) =>
              unawaited(analytics.setEnabled(enabled));
          await analytics.setEnabled(_usageDataController.analyticsEnabled);
          await appOpenReporter.reportOnce();
        },
        onError: (Object error) =>
            debugPrint('PostHog setup failed, continuing without it: $error'),
      ),
    );
  }
  final themeStore = SharedPrefsThemePreferenceStore();
  ThemeMode initialThemeMode;
  try {
    initialThemeMode = await themeStore.read();
  } catch (_) {
    initialThemeMode = ThemeMode.system;
  }
  unawaited(deleteLegacyHomeTargets());
  await launchMarkReady;
  final app = App(
    hostedAnalytics: createHostedAnalytics(),
    onSessionFailure: SessionFailureReports(
      crashReporter,
      isEnabled: () => _usageDataController.crashReportsEnabled,
    ).record,
    themeController: ThemeController(
      store: themeStore,
      initialMode: initialThemeMode,
    ),
  );
  runApp(ComputerConnectRuntimeScope(analytics: _productAnalytics, child: app));
  unawaited(deleteRetiredRemoteTranscripts());
}

List<SingleChildWidget> buildRootProviders() => [
  Provider<PushService>.value(value: _pushService),
  Provider<PushMessageCoordinator>.value(value: _pushMessageCoordinator),
  Provider<FeedbackReportRepository>.value(value: _feedbackReportRepository),
  Provider<ModelPickerTabStore>(
    create: (_) => SharedPrefsModelPickerTabStore(),
  ),
  ChangeNotifierProvider<NotificationsViewModel>.value(
    value: _notificationsViewModel,
  ),
  ChangeNotifierProvider<DecisionAlertsViewModel>(
    create: (_) => DecisionAlertsViewModel(
      repository: _notificationsViewModel.repository,
      isConfigured: () => AppConfig.hasAuthApiConfig,
    ),
  ),
  ChangeNotifierProvider<SatisfactionPromptController>.value(
    value: _satisfactionPromptController,
  ),
  ChangeNotifierProvider<DesktopAppPromptController>(
    create: (_) => DesktopAppPromptController(
      isActive: () => AppConfig.hasAuthApiConfig,
      downloadUrl: desktopDownloadUrl,
      sharer: SharePlusLinkSharer(),
      showPrompt: showDesktopAppPromptSheet,
    ),
  ),
  Provider<DesktopAppLink>(
    create: (context) =>
        DesktopAppPromptLink(context.read<DesktopAppPromptController>()),
  ),
];

class App extends StatelessWidget {
  const App({
    super.key,
    required this.themeController,
    required this.hostedAnalytics,
    required this.onSessionFailure,
  });

  final ThemeController themeController;

  final HostedAnalytics hostedAnalytics;

  final SessionFailureReporter onSessionFailure;

  @override
  Widget build(BuildContext context) {
    return MultiProvider(
      providers: [
        ChangeNotifierProvider<ThemeController>.value(value: themeController),
        ChangeNotifierProvider<UsageDataController>.value(
          value: _usageDataController,
        ),
        ...buildRootProviders(),
      ],
      child: ValueListenableBuilder<ApiEnvironment>(
        valueListenable: AppConfig.environmentListenable,
        builder: (context, apiEnvironment, _) => ValueListenableBuilder<bool>(
          valueListenable: DemoMode.enabled,
          builder: (context, demoModeEnabled, _) => MultiProvider(
            key: ValueKey((demoModeEnabled, apiEnvironment)),
            providers: [
              Provider<RustAuthHttpClient?>(
                create: (_) =>
                    AppConfig.hasAuthApiConfig ? RustAuthHttpClient() : null,
                dispose: (_, transport) => transport?.close(),
              ),
              ChangeNotifierProvider<AuthViewModel>(
                create: (context) {
                  final transport = context.read<RustAuthHttpClient?>();
                  return AuthViewModel(
                    repository: transport == null
                        ? MockAuthRepository()
                        : _buildHttpAuthRepository(transport, onSessionFailure),
                    onSessionFailure: onSessionFailure,
                    loadOrganizations: _loadOrganizations,
                    workspaceContextStore: SharedPrefsWorkspaceContextStore(
                      namespace: apiEnvironment.name,
                    ),
                    beforeSignOut: () => cleanUpBeforeSignOut(
                      token: _sessionStore.currentToken,
                      transport: context.read<ComputerConnectTransport?>(),
                      unregisterPush: () => _pushService.onSignedOut(null),
                    ),
                    beforeSignInAgain: () => cleanUpBeforeSignInAgain(
                      token: _sessionStore.currentToken,
                      transport: context.read<ComputerConnectTransport?>(),
                      unregisterPush: () => _pushService.onSignedOut(null),
                    ),
                    beforeStorageReset: () async => context
                        .read<ComputerConnectTransport?>()
                        ?.forgetStore(),
                  )..restore();
                },
              ),
            ],
            child: MultiProvider(
              providers: [
                workspaceContextProvider(),
                HostedAnalyticsBinding(analytics: hostedAnalytics),
                ArtifactsBinding(
                  apiClient: _apiClient,
                  appOrigin: AppConfig.apiBaseUrl,
                  report: handledErrorReporter(
                    isEnabled: () => _usageDataController.crashReportsEnabled,
                  ),
                ),
              ],
              child: PushLifecycleBinding(
                child: Consumer<ThemeController>(
                  builder: (context, theme, _) => MaterialApp(
                    title: Brand.displayName,
                    debugShowCheckedModeBanner: false,
                    navigatorObservers: [appRouteObserver],
                    theme: AppTheme.light,
                    darkTheme: AppTheme.dark,
                    themeMode: theme.mode,
                    builder: (context, child) =>
                        AnnotatedRegion<SystemUiOverlayStyle>(
                          value: SystemUiOverlayStyle(
                            systemNavigationBarColor: Theme.of(
                              context,
                            ).scaffoldBackgroundColor,
                            systemNavigationBarDividerColor: Colors.transparent,
                            systemNavigationBarIconBrightness:
                                Theme.of(context).brightness == Brightness.dark
                                ? Brightness.light
                                : Brightness.dark,
                            systemNavigationBarContrastEnforced: false,
                          ),
                          child: IosFoldRegionScope(
                            child: ColoredBox(
                              color: Theme.of(context).scaffoldBackgroundColor,
                              child: FoldSafeArea(child: child!),
                            ),
                          ),
                        ),
                    home: const AuthGate(),
                  ),
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}

class PushLifecycleBinding extends StatefulWidget {
  const PushLifecycleBinding({super.key, required this.child});

  final Widget child;

  @override
  State<PushLifecycleBinding> createState() => _PushLifecycleBindingState();
}

class _PushLifecycleBindingState extends State<PushLifecycleBinding>
    with WidgetsBindingObserver {
  late final AuthViewModel _auth = context.read<AuthViewModel>();
  late final PushService _service = context.read<PushService>();
  late final NotificationsViewModel _notifications = context
      .read<NotificationsViewModel>();
  late final DecisionAlertsViewModel _decisionAlerts = context
      .read<DecisionAlertsViewModel>();
  late AuthStatus _previousStatus;
  late bool _previousHasAccount;

  @override
  void initState() {
    super.initState();
    _previousStatus = _auth.status;
    _previousHasAccount = _auth.hasAccount;
    _auth.addListener(_handleAuthChange);
    WidgetsBinding.instance.addObserver(this);
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _auth.removeListener(_handleAuthChange);
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state != AppLifecycleState.resumed) return;
    unawaited(_service.onAppResumed());
  }

  void _handleAuthChange() {
    final status = _auth.status;
    final hasAccount = _auth.hasAccount;
    if (status == _previousStatus && hasAccount == _previousHasAccount) return;
    _previousStatus = status;
    _previousHasAccount = hasAccount;
    if (hasAccount) {
      unawaited(_service.onAuthenticated());
      unawaited(_notifications.load());
      unawaited(_decisionAlerts.load());
      unawaited(_pushMessageCoordinator.start());
    } else if (status == AuthStatus.unauthenticated) {
      unawaited(_pushMessageCoordinator.stop());
      unawaited(_service.onSignedOut(null));
    }
  }

  @override
  Widget build(BuildContext context) => widget.child;
}

class AuthGate extends StatelessWidget {
  const AuthGate({super.key});

  @override
  Widget build(BuildContext context) {
    final auth = context.watch<AuthViewModel>();
    return switch (auth.status) {
      AuthStatus.validationFailed => const SessionRecoveryScreen(),
      AuthStatus.unknown => const LaunchView(),
      AuthStatus.unauthenticated ||
      AuthStatus.authenticating => const SignInScreen(),
      AuthStatus.twoFactorPending => const TwoFactorScreen(),
      AuthStatus.authenticated => _authenticatedApp(context, auth),
    };
  }

  Widget _authenticatedApp(BuildContext context, AuthViewModel auth) {
    final orgId = auth.activeOrgId;
    final mode = resolveAuthenticatedShellMode(
      hasApiConfig: AppConfig.hasAuthApiConfig,
      isGuest: auth.isGuest,
      orgId: orgId,
      hasOrganizations: auth.organizations.isNotEmpty,
      hasPersonalOrganization: auth.personalOrganizationId != null,
      organizationsLoadFailed: auth.organizationsLoadFailed,
    );
    final hasTeams = auth.organizations.isNotEmpty;
    final tabs = homeTabsOf(context, mode);
    final landingTab = landingTabForShellMode(mode);
    final membersTab = membersTabForShellMode(mode, hasTeams: hasTeams);
    final shell = switch (mode) {
      AuthenticatedShellMode.organizationsUnavailable => _shell(
        auth: auth,
        tabs: tabs,
        landingTab: landingTab,
        child: HomeShell(
          refreshActivity: refreshActivityFeed,
          activityAccount: watchActivityAccount,
          membersTab: membersTab,
        ),
      ),
      AuthenticatedShellMode.noOrganization => _shell(
        auth: auth,
        tabs: tabs,
        landingTab: landingTab,
        child: MultiProvider(
          providers: buildNoOrganizationShellProviders(),
          child: HomeShell(
            refreshActivity: refreshActivityFeed,
            activityAccount: watchActivityAccount,
            membersTab: membersTab,
          ),
        ),
      ),
      AuthenticatedShellMode.personal => _shell(
        auth: auth,
        tabs: tabs,
        landingTab: landingTab,
        child: KeyedSubtree(
          key: ValueKey('personal-context:${auth.personalOrganizationId}'),
          child: MultiProvider(
            providers: buildPersonalShellProviders(auth.personalOrganizationId),
            child: HomeShell(
              refreshActivity: refreshActivityFeed,
              activityAccount: watchActivityAccount,
              membersTab: membersTab,
            ),
          ),
        ),
      ),
      AuthenticatedShellMode.guest => _shell(
        auth: auth,
        tabs: tabs,
        landingTab: landingTab,
        child: HomeShell(
          refreshActivity: refreshActivityFeed,
          activityAccount: watchActivityAccount,
          membersTab: membersTab,
          accountTab: GuestAccountScreen(
            onSignIn: GuestSignInScreen.open,
            onLeaveGuestMode: auth.signOut,
          ),
        ),
      ),
      AuthenticatedShellMode.organization => _shell(
        auth: auth,
        tabs: tabs,
        landingTab: landingTab,
        child: KeyedSubtree(
          key: ValueKey(orgId),
          child: MultiProvider(
            providers: buildOrganizationShellProviders(orgId),
            child: HomeShell(
              refreshActivity: refreshActivityFeed,
              activityAccount: watchActivityAccount,
              membersTab: membersTab,
            ),
          ),
        ),
      ),
    };
    return shell;
  }

  Widget _shell({
    required AuthViewModel auth,
    required List<HomeTab> tabs,
    required HomeTab landingTab,
    required Widget child,
  }) {
    return MultiProvider(
      providers: buildSharedShellProviders(),
      child: TurnFeedbackScope(
        apiClient: _apiClient,
        child: HomeTabControllerProvider(
          tabs: tabs,
          initialTab: landingTab,
          child: ComputerConnectScope(
            key: ValueKey(
              '${AppConfig.apiBaseUrl}:${auth.user?.id ?? 'guest'}',
            ),
            accountId: auth.user?.id,
            sessionToken: _sessionStore.currentToken,
            twoFactorProof: _sessionStore.currentTwoFactorProof,
            enabled: auth.hasAccount && AppConfig.hasAuthApiConfig,
            displayName: auth.user?.name,
            guest: auth.user?.isAnonymous ?? true,
            child: PushTapBinding(
              coordinator: _pushMessageCoordinator,
              child: DesktopAppPromptBinding(child: child),
            ),
          ),
        ),
      ),
    );
  }
}

List<SingleChildWidget> buildSharedShellProviders() => [
  ChangeNotifierProvider<OrgViewModel>(
    create: (_) => OrgViewModel(repository: _buildOrgRepository()),
  ),
  ChangeNotifierProvider<ApiKeysViewModel>(
    create: (_) =>
        ApiKeysViewModel(repository: _buildApiKeysRepository())..load(),
  ),
  ChangeNotifierProvider<AuthSourcesViewModel>(
    create: (_) =>
        AuthSourcesViewModel(repository: _buildAuthSourcesRepository())..load(),
  ),
  ChangeNotifierProvider<ProfileViewModel>(
    create: (_) => ProfileViewModel(repository: _buildProfileRepository()),
  ),
  ChangeNotifierProvider<TwoFactorViewModel>(
    create: (_) => TwoFactorViewModel(
      repository: _buildTwoFactorRepository(),
      issuer: Brand.displayName,
    )..load(),
  ),
];

List<SingleChildWidget> buildNoOrganizationShellProviders() => [
  ChangeNotifierProvider<IncomingInvitationsViewModel>(
    create: (_) => IncomingInvitationsViewModel(
      repository: _buildIncomingInvitationsRepository(),
    )..load(),
  ),
];

void refreshActivityFeed(BuildContext context) =>
    context.read<FeedViewModel>().loadFeed();

ActivityAccount watchActivityAccount(BuildContext context) {
  final auth = context.watch<AuthViewModel>();
  return (
    isPersonalActive: auth.isPersonalActive,
    organizationName: auth.activeOrganization?.name,
    viewPersonal: auth.personalOrganizationId == null
        ? null
        : () => unawaited(
            auth.selectWorkspaceContext(const WorkspaceContext.personal()),
          ),
  );
}

List<SingleChildWidget> buildPersonalShellProviders(
  String? personalOrganizationId,
) => [
  if (personalOrganizationId != null)
    ChangeNotifierProvider<FeedViewModel>(
      create: (_) => FeedViewModel(
        repository: _buildPersonalFeedRepository(personalOrganizationId),
      )..loadFeed(),
    ),
  ...buildNoOrganizationShellProviders(),
];

List<SingleChildWidget> buildOrganizationShellProviders(String? orgId) => [
  ChangeNotifierProvider<FeedViewModel>(
    create: (_) =>
        FeedViewModel(repository: _buildFeedRepository(orgId))..loadFeed(),
  ),
  ChangeNotifierProvider<StatsViewModel>(
    create: (_) =>
        StatsViewModel(repository: _buildStatsRepository(orgId))..loadUsage(),
  ),
  ChangeNotifierProvider<MembersViewModel>(
    create: (_) =>
        MembersViewModel(repository: _buildMembersRepository(orgId))..load(),
  ),
  ChangeNotifierProvider<OrgSettingsViewModel>(
    create: (_) =>
        OrgSettingsViewModel(repository: _buildOrgSettingsRepository(orgId)),
  ),
  ChangeNotifierProvider<SubTeamsViewModel>(
    create: (_) =>
        SubTeamsViewModel(repository: _buildSubTeamsRepository(orgId)),
  ),
];
