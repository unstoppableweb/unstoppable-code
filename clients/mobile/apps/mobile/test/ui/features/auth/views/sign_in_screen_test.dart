import 'dart:async';
import 'dart:convert';
import 'package:flutter/foundation.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:mobile/data/models/sign_in_options.dart';
import 'package:mobile/data/services/api_client.dart';
import 'package:mobile/data/services/auth_api_service.dart';
import 'package:mobile/data/services/oauth_authenticator.dart';
import 'package:mobile/data/services/session_store.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:provider/provider.dart';
import 'package:mobile/config/api_environment.dart';
import 'package:mobile/config/app_config.dart';
import 'package:mobile/config/demo_mode.dart';
import 'package:mobile/data/repositories/auth_repository.dart';
import 'package:mobile/ui/core/theme.dart';
import 'package:mobile/ui/features/auth/view_models/auth_view_model.dart';
import 'package:mobile/ui/features/auth/views/guest_sign_in_screen.dart';
import 'package:mobile/ui/features/auth/views/sign_in_methods.dart';
import 'package:mobile/ui/features/auth/views/sign_in_screen.dart';
import 'package:mobile/ui/features/auth/views/two_factor_screen.dart';
import 'package:mobile/data/services/pkce.dart';

void main() {
  group('SignInScreen', () {
    setUp(() {
      DemoMode.enabled.value = false;
      AppConfig.configureEnvironmentController(
        ApiEnvironmentController(
          productionBaseUrl: 'https://production.test',
          stagingBaseUrl: 'https://staging.test',
          initialEnvironment: ApiEnvironment.production,
          preferenceStore: InMemoryApiEnvironmentPreferenceStore(),
        ),
      );
    });
    tearDown(() => DemoMode.enabled.value = false);

    for (final outcome in [
      'success',
      'cancel',
      'two_factor_required',
      'provider_unavailable',
    ]) {
      testWidgets('Google button completes the $outcome browser flow', (
        tester,
      ) async {
        final store = InMemorySessionStore();
        final browser = _ProviderBrowser(outcome);
        final requests = <http.Request>[];
        final auth = AuthViewModel(
          repository: HttpAuthRepository(
            sessionStore: store,
            oauthAuthenticator: browser,
            service: AuthApiService(
              apiClient: ApiClient(
                baseUrl: 'https://production.test',
                tokenProvider: () => store.currentToken,
                httpClient: MockClient((request) async {
                  requests.add(request);
                  if (request.url.path == '/api/mobile/email-auth') {
                    return http.Response('{"enabled":false}', 200);
                  }
                  if (request.url.path == '/api/mobile/oauth-token') {
                    return http.Response(
                      jsonEncode({'token': 'google-session'}),
                      200,
                    );
                  }
                  return http.Response(
                    jsonEncode({
                      'user': {
                        'id': 'google-user',
                        'email': 'user@example.com',
                      },
                    }),
                    200,
                  );
                }),
              ),
            ),
          ),
        );
        addTearDown(auth.dispose);
        await tester.pumpWidget(
          ChangeNotifierProvider.value(
            value: auth,
            child: MaterialApp(
              theme: AppTheme.light,
              home: const SignInScreen(),
            ),
          ),
        );
        await tester.pumpAndSettle();
        final button = find.widgetWithText(
          FilledButton,
          'Continue with Google',
        );
        expect(button, findsOneWidget);
        await tester.ensureVisible(button);
        await tester.tap(button);
        await tester.pumpAndSettle();
        expect(browser.start!.queryParameters['provider'], 'google');
        expect(browser.start!.queryParameters['code_challenge'], hasLength(43));
        if (outcome == 'success') {
          expect(auth.status, AuthStatus.authenticated);
          expect(store.currentToken, 'google-session');
          expect(requests.map((r) => r.url.path), [
            '/api/mobile/email-auth',
            '/api/mobile/oauth-token',
            '/api/auth/get-session',
          ]);
        } else {
          expect(store.currentToken, isNull);
          expect(requests.map((r) => r.url.path), ['/api/mobile/email-auth']);
          expect(
            auth.status,
            outcome == 'two_factor_required'
                ? AuthStatus.twoFactorPending
                : AuthStatus.unauthenticated,
          );
          if (outcome == 'provider_unavailable') {
            expect(
              find.text(
                'This sign-in method is currently unavailable. Please try another method.',
              ),
              findsOneWidget,
            );
          }
        }
        expect(tester.takeException(), isNull);
      });
    }

    for (final (:probe, :offersEmail) in [
      (probe: 'enabled', offersEmail: true),
      (probe: 'pending', offersEmail: true),
      (probe: 'offline', offersEmail: true),
      (probe: 'server-error', offersEmail: true),
      (probe: 'malformed', offersEmail: true),
      (probe: 'disabled', offersEmail: false),
      (probe: 'old-server', offersEmail: false),
    ]) {
      for (final guest in [false, true]) {
        testWidgets(
          '$probe probe offers the right methods to a '
          '${guest ? 'guest' : 'signed-out person'}',
          (tester) async {
            final answer = Completer<http.Response>();
            final store = InMemorySessionStore();
            if (guest) await store.save('guest-token');
            final auth = AuthViewModel(
              repository: HttpAuthRepository(
                sessionStore: store,
                service: AuthApiService(
                  apiClient: ApiClient(
                    baseUrl: 'https://production.test',
                    httpClient: MockClient((request) async {
                      if (request.url.path == '/api/auth/get-session') {
                        return http.Response(
                          jsonEncode({
                            'user': {
                              'id': 'guest',
                              'email': 'guest@example.test',
                              'isAnonymous': true,
                            },
                          }),
                          200,
                        );
                      }
                      return switch (probe) {
                        'enabled' => http.Response(_offersEverything, 200),
                        'pending' => await answer.future,
                        'offline' => throw http.ClientException('offline'),
                        'server-error' => http.Response('{}', 503),
                        'malformed' => http.Response('<html></html>', 200),
                        'disabled' => http.Response('{"enabled":false}', 200),
                        _ => http.Response('{}', 404),
                      };
                    }),
                  ),
                ),
              ),
            );
            addTearDown(auth.dispose);
            if (guest) await auth.restore();
            await tester.pumpWidget(
              ChangeNotifierProvider.value(
                value: auth,
                child: MaterialApp(
                  home: guest
                      ? const GuestSignInScreen()
                      : const SignInScreen(),
                ),
              ),
            );
            await tester.pump(const Duration(seconds: 1));
            await tester.pump(const Duration(seconds: 1));
            final isIOS = defaultTargetPlatform == TargetPlatform.iOS;
            expect(find.byType(SignInMethods), findsOneWidget);
            expect(find.textContaining('Unstoppable'), findsNothing);
            expect(find.text('Continue with Google'), findsOneWidget);
            expect(find.text('Continue with GitHub'), findsOneWidget);
            expect(
              find.text('Sign in with Apple'),
              isIOS ? findsOneWidget : findsNothing,
            );
            expect(
              find.text('Continue with email'),
              offersEmail ? findsOneWidget : findsNothing,
            );
            expect(
              find.byKey(const Key('signInOptionsFailed')),
              ['offline', 'server-error', 'malformed'].contains(probe)
                  ? findsOneWidget
                  : findsNothing,
            );
            if (!guest) {
              DemoMode.enabled.value = true;
              await tester.pumpAndSettle();
              expect(
                find.byKey(const Key('reviewerSignInButton')),
                findsOneWidget,
              );
            }
            answer.complete(http.Response(_offersEverything, 200));
            await tester.pump();
            expect(tester.takeException(), isNull);
          },
          variant: const TargetPlatformVariant({
            TargetPlatform.android,
            TargetPlatform.iOS,
          }),
        );
      }
    }

    testWidgets('a failed check keeps email off once the server said so', (
      tester,
    ) async {
      var online = true;
      final auth = AuthViewModel(
        repository: HttpAuthRepository(
          sessionStore: InMemorySessionStore(),
          service: AuthApiService(
            apiClient: ApiClient(
              baseUrl: 'https://production.test',
              httpClient: MockClient((request) async {
                if (!online) throw http.ClientException('offline');
                return http.Response('{"enabled":false}', 200);
              }),
            ),
          ),
        ),
      );
      addTearDown(auth.dispose);
      await tester.pumpWidget(
        ChangeNotifierProvider.value(
          value: auth,
          child: const MaterialApp(home: SignInScreen()),
        ),
      );
      await tester.pumpAndSettle();
      expect(find.text('Continue with email'), findsNothing);
      online = false;
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
      await tester.pump(const Duration(seconds: 1));
      await tester.pump(const Duration(seconds: 1));
      expect(find.text('Continue with email'), findsNothing);
      expect(find.text('Continue with Google'), findsOneWidget);
    });

    testWidgets('the email form follows the server once it answers', (
      tester,
    ) async {
      var status = 503;
      var body = '{}';
      Completer<void>? gate;
      final auth = AuthViewModel(
        repository: HttpAuthRepository(
          sessionStore: InMemorySessionStore(),
          service: AuthApiService(
            apiClient: ApiClient(
              baseUrl: 'https://production.test',
              httpClient: MockClient((request) async {
                await gate?.future;
                return http.Response(body, status);
              }),
            ),
          ),
        ),
      );
      addTearDown(auth.dispose);
      await tester.pumpWidget(
        ChangeNotifierProvider.value(
          value: auth,
          child: MaterialApp(theme: AppTheme.light, home: const SignInScreen()),
        ),
      );
      await tester.pumpAndSettle();
      Future<void> settle() async {
        for (var second = 0; second < 4; second++) {
          await tester.pump(const Duration(seconds: 1));
        }
        await tester.pumpAndSettle();
      }

      Future<void> resume() async {
        tester.binding.handleAppLifecycleStateChanged(
          AppLifecycleState.inactive,
        );
        tester.binding.handleAppLifecycleStateChanged(
          AppLifecycleState.resumed,
        );
        await settle();
      }

      final entry = find.text('Continue with email');
      await tester.ensureVisible(entry);
      await tester.tap(entry);
      await settle();
      expect(find.text(signInOptionsFailedMessage), findsOneWidget);
      expect(find.text('Create an account'), findsOneWidget);

      status = 200;
      body = '{"enabled":true,"signUpClosed":true}';
      await resume();
      expect(find.text(signInOptionsFailedMessage), findsNothing);
      expect(find.text('Create an account'), findsNothing);
      expect(find.byKey(const Key('emailSignUpClosed')), findsOneWidget);

      body = '{"enabled":false}';
      await resume();
      expect(find.byKey(const Key('emailSubmit')), findsNothing);
      status = 503;
      gate = Completer<void>();
      await tester.tap(find.text('Try again'));
      await tester.pump();
      expect(find.text('Checking…'), findsOneWidget);
      gate.complete();
      gate = null;
      await settle();
      expect(find.text(signInOptionsFailedMessage), findsOneWidget);
      status = 200;
      body = '{"enabled":true}';
      await tester.tap(find.text('Try again'));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('emailSubmit')), findsOneWidget);
      expect(tester.takeException(), isNull);
    });

    testWidgets('a check applies while the email form is in use', (
      tester,
    ) async {
      var probe = '{"enabled":true}';
      Completer<void>? gate;
      final auth = AuthViewModel(
        repository: HttpAuthRepository(
          sessionStore: InMemorySessionStore(),
          service: AuthApiService(
            apiClient: ApiClient(
              baseUrl: 'https://production.test',
              httpClient: MockClient((request) async {
                if (request.url.path != '/api/mobile/email-auth') {
                  return http.Response('{}', 404);
                }
                final body = probe;
                await gate?.future;
                return http.Response(body, 200);
              }),
            ),
          ),
        ),
      );
      addTearDown(auth.dispose);
      await tester.pumpWidget(
        ChangeNotifierProvider.value(
          value: auth,
          child: MaterialApp(theme: AppTheme.light, home: const SignInScreen()),
        ),
      );
      await tester.pumpAndSettle();
      final entry = find.text('Continue with email');
      await tester.ensureVisible(entry);
      await tester.tap(entry);
      await tester.pumpAndSettle();
      await tester.tap(find.text('Create an account'));
      await tester.pumpAndSettle();
      expect(find.text('Create your account'), findsOneWidget);
      await tester.tap(find.byTooltip('Show password'));
      await tester.pumpAndSettle();
      expect(find.byTooltip('Hide password'), findsOneWidget);

      Future<void> check(String body) async {
        probe = body;
        gate = Completer<void>();
        tester.binding.handleAppLifecycleStateChanged(
          AppLifecycleState.inactive,
        );
        tester.binding.handleAppLifecycleStateChanged(
          AppLifecycleState.resumed,
        );
        await tester.pump();
      }

      Future<void> answer() async {
        gate!.complete();
        gate = null;
        await tester.pumpAndSettle();
      }

      await check('{"enabled":true,"signUpClosed":true}');
      await tester.enterText(
        find.byKey(const Key('emailAddress')),
        'email@example.test',
      );
      await answer();
      expect(find.text('Create your account'), findsNothing);
      expect(find.byKey(const Key('emailSignUpClosed')), findsOneWidget);
      expect(find.text('email@example.test'), findsOneWidget);
      expect(find.byTooltip('Show password'), findsOneWidget);

      await check('{"enabled":true}');
      await tester.enterText(
        find.byKey(const Key('emailPassword')),
        'A local password 832!',
      );
      await tester.ensureVisible(find.byKey(const Key('emailSubmit')));
      await tester.tap(find.byKey(const Key('emailSubmit')));
      await tester.pump();
      await tester.pump();
      expect(find.byKey(const Key('emailSubmit')), findsNothing);
      await answer();
      expect(find.byKey(const Key('emailSubmit')), findsNothing);
      await tester.tap(find.text('Try again'));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('emailSubmit')), findsOneWidget);
      expect(find.text('Create an account'), findsOneWidget);
      expect(tester.takeException(), isNull);
    });

    testWidgets('a failed check shows on an edited form until a request', (
      tester,
    ) async {
      var probes = 0;
      final later = Completer<void>();
      final auth = AuthViewModel(
        repository: HttpAuthRepository(
          sessionStore: InMemorySessionStore(),
          service: AuthApiService(
            apiClient: ApiClient(
              baseUrl: 'https://production.test',
              httpClient: MockClient((request) async {
                if (request.url.path != '/api/mobile/email-auth') {
                  return http.Response('{"verification_required":true}', 200);
                }
                if (++probes == 1) {
                  return http.Response('{"enabled":true}', 200);
                }
                await later.future;
                return http.Response('{}', 503);
              }),
            ),
          ),
        ),
      );
      addTearDown(auth.dispose);
      await tester.pumpWidget(
        ChangeNotifierProvider.value(
          value: auth,
          child: MaterialApp(theme: AppTheme.light, home: const SignInScreen()),
        ),
      );
      await tester.pumpAndSettle();
      final entry = find.text('Continue with email');
      await tester.ensureVisible(entry);
      await tester.tap(entry);
      await tester.pumpAndSettle();
      await tester.enterText(
        find.byKey(const Key('emailAddress')),
        'email@example.test',
      );
      later.complete();
      for (var second = 0; second < 5; second++) {
        await tester.pump(const Duration(seconds: 1));
      }
      expect(find.text(signInOptionsFailedMessage), findsOneWidget);
      expect(find.text('email@example.test'), findsOneWidget);
      expect(find.byKey(const Key('emailSubmit')), findsOneWidget);

      await tester.enterText(
        find.byKey(const Key('emailPassword')),
        'A local password 832!',
      );
      await tester.ensureVisible(find.byKey(const Key('emailSubmit')));
      await tester.tap(find.byKey(const Key('emailSubmit')));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 100));
      expect(find.text('Check your email'), findsOneWidget);
      expect(find.text(signInOptionsFailedMessage), findsNothing);
      expect(tester.takeException(), isNull);
    });

    testWidgets('email can come back when it is the only method', (
      tester,
    ) async {
      var enabled = true;
      final auth = AuthViewModel(
        repository: HttpAuthRepository(
          sessionStore: InMemorySessionStore(),
          service: AuthApiService(
            apiClient: ApiClient(
              baseUrl: 'https://production.test',
              httpClient: MockClient((request) async {
                if (request.url.path != '/api/mobile/email-auth') {
                  return http.Response(
                    '{"error":"EMAIL_AUTH_UNAVAILABLE"}',
                    503,
                  );
                }
                return http.Response(
                  jsonEncode({'enabled': enabled, 'providers': <String>[]}),
                  200,
                );
              }),
            ),
          ),
        ),
      );
      addTearDown(auth.dispose);
      await tester.pumpWidget(
        ChangeNotifierProvider.value(
          value: auth,
          child: MaterialApp(theme: AppTheme.light, home: const SignInScreen()),
        ),
      );
      await tester.pumpAndSettle();
      final entry = find.text('Continue with email');
      final submit = find.byKey(const Key('emailSubmit'));
      await tester.tap(entry);
      await tester.pumpAndSettle();
      await tester.enterText(
        find.byKey(const Key('emailAddress')),
        'email@example.test',
      );
      await tester.enterText(
        find.byKey(const Key('emailPassword')),
        'A local password 832!',
      );
      await tester.ensureVisible(submit);
      await tester.tap(submit);
      await tester.pumpAndSettle();
      expect(submit, findsNothing);
      await tester.tap(find.text('Back to sign in'));
      await tester.pumpAndSettle();
      expect(entry, findsOneWidget);

      enabled = false;
      await tester.tap(entry);
      await tester.pumpAndSettle();
      expect(submit, findsNothing);
      await tester.tap(find.text('Back to sign in'));
      await tester.pumpAndSettle();
      expect(entry, findsNothing);
      expect(find.byKey(const Key('signInNoMethod')), findsOneWidget);

      enabled = true;
      await tester.tap(find.text('Try again'));
      await tester.pumpAndSettle();
      expect(entry, findsOneWidget);
      expect(find.byKey(const Key('signInNoMethod')), findsNothing);
      expect(tester.takeException(), isNull);
    });

    testWidgets('a late "email is off" answer lets a guest finish signing in', (
      tester,
    ) async {
      final store = InMemorySessionStore();
      await store.save('guest-token');
      final probe = Completer<void>();
      final session = Completer<void>();
      var probes = 0;
      final auth = AuthViewModel(
        repository: HttpAuthRepository(
          sessionStore: store,
          service: AuthApiService(
            apiClient: ApiClient(
              baseUrl: 'https://production.test',
              tokenProvider: () => store.currentToken,
              httpClient: MockClient((request) async {
                switch (request.url.path) {
                  case '/api/mobile/email-auth':
                    if (++probes == 1) {
                      return http.Response('{"enabled":true}', 200);
                    }
                    await probe.future;
                    return http.Response('{"enabled":false}', 200);
                  case '/api/mobile/email-auth/sign-in':
                    return http.Response('{"code":"email-code"}', 200);
                  case '/api/mobile/oauth-token':
                    return http.Response('{"token":"email-token"}', 200);
                  default:
                    final guest =
                        request.headers['authorization'] ==
                        'Bearer guest-token';
                    if (!guest) await session.future;
                    return http.Response(
                      jsonEncode({
                        'user': {
                          'id': guest ? 'guest' : 'email-user',
                          'email': 'email@example.test',
                          'isAnonymous': guest,
                        },
                      }),
                      200,
                    );
                }
              }),
            ),
          ),
        ),
      );
      addTearDown(auth.dispose);
      await auth.restore();
      expect(auth.isGuest, isTrue);
      await tester.pumpWidget(
        ChangeNotifierProvider.value(
          value: auth,
          child: MaterialApp(
            theme: AppTheme.light,
            home: Builder(
              builder: (context) => TextButton(
                onPressed: () => Navigator.of(context).push(
                  MaterialPageRoute<void>(
                    builder: (_) => const GuestSignInScreen(),
                  ),
                ),
                child: const Text('Open sign-in'),
              ),
            ),
          ),
        ),
      );
      await tester.tap(find.text('Open sign-in'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Continue with email'));
      await tester.pumpAndSettle();
      await tester.enterText(
        find.byKey(const Key('emailAddress')),
        'email@example.test',
      );
      await tester.enterText(
        find.byKey(const Key('emailPassword')),
        'A local password 832!',
      );
      await tester.tap(find.byKey(const Key('emailSubmit')));
      for (var turn = 0; turn < 5; turn++) {
        await tester.pump();
      }
      expect(store.currentToken, 'email-token');
      probe.complete();
      for (var turn = 0; turn < 5; turn++) {
        await tester.pump();
      }
      session.complete();
      for (var turn = 0; turn < 5; turn++) {
        await tester.pump(const Duration(milliseconds: 100));
      }
      expect(auth.user?.id, 'email-user');
      expect(auth.hasAccount, isTrue);
      expect(tester.takeException(), isNull);
    });

    for (final formOpen in [true, false]) {
      testWidgets('a failed newer check keeps an "email is off" answer from '
          '${formOpen ? 'after' : 'just before'} the form opens', (
        tester,
      ) async {
        final first = Completer<void>();
        var probes = 0;
        final auth = AuthViewModel(
          repository: HttpAuthRepository(
            sessionStore: InMemorySessionStore(),
            service: AuthApiService(
              apiClient: ApiClient(
                baseUrl: 'https://production.test',
                httpClient: MockClient((request) async {
                  if (++probes > 1) return http.Response('{}', 503);
                  await first.future;
                  return http.Response('{"enabled":false}', 200);
                }),
              ),
            ),
          ),
        );
        addTearDown(auth.dispose);
        await tester.pumpWidget(
          ChangeNotifierProvider.value(
            value: auth,
            child: MaterialApp(
              theme: AppTheme.light,
              home: const SignInScreen(),
            ),
          ),
        );
        await tester.pump();
        final entry = find.text('Continue with email');
        await tester.ensureVisible(entry);
        await tester.tap(entry);
        if (formOpen) {
          await tester.pump();
          await tester.pump(const Duration(milliseconds: 100));
        }
        first.complete();
        await tester.idle();
        for (var second = 0; second < 5; second++) {
          await tester.pump(const Duration(seconds: 1));
        }
        expect(find.byKey(const Key('emailSubmit')), findsNothing);
        await tester.tap(find.text('Back to sign in'));
        await tester.pumpAndSettle();
        for (var second = 0; second < 5; second++) {
          await tester.pump(const Duration(seconds: 1));
        }
        expect(find.text('Continue with email'), findsNothing);
        expect(find.text('Continue with Google'), findsOneWidget);
        expect(tester.takeException(), isNull);
      });
    }

    testWidgets('shows only the providers the server offers', (tester) async {
      tester.view.physicalSize = const Size(390, 844);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);
      final requests = <http.Request>[];
      final auth = AuthViewModel(
        repository: HttpAuthRepository(
          sessionStore: InMemorySessionStore(),
          service: AuthApiService(
            apiClient: ApiClient(
              baseUrl: 'https://production.test',
              httpClient: MockClient((request) async {
                requests.add(request);
                return http.Response(
                  jsonEncode({
                    'enabled': false,
                    'providers': ['google', 'apple'],
                    'signUpClosed': true,
                  }),
                  200,
                );
              }),
            ),
          ),
        ),
      );
      addTearDown(auth.dispose);
      await tester.pumpWidget(
        ChangeNotifierProvider.value(
          value: auth,
          child: MaterialApp(theme: AppTheme.light, home: const SignInScreen()),
        ),
      );
      await tester.pumpAndSettle();
      expect(requests.map((r) => r.url.path), ['/api/mobile/email-auth']);
      expect(find.text('Continue with Google'), findsOneWidget);
      expect(find.text('Continue with GitHub'), findsNothing);
      expect(find.byKey(const Key('signInApple')), findsNothing);
      expect(find.text('Continue with email'), findsNothing);
      expect(find.text('Sign in'), findsOneWidget);
      expect(find.text('Sign in or create an account'), findsNothing);
      expect(tester.takeException(), isNull);
    });

    for (final flow in [
      'success',
      'verification',
      'pending-signin',
      'reset',
      'two-factor',
      'validation-failure',
      'probe-down',
    ]) {
      testWidgets(
        'native email $flow completes PKCE through the auth lifecycle',
        (tester) async {
          tester.view.physicalSize = const Size(390, 844);
          tester.view.devicePixelRatio = 1;
          addTearDown(tester.view.resetPhysicalSize);
          addTearDown(tester.view.resetDevicePixelRatio);
          final store = InMemorySessionStore();
          final requests = <http.Request>[];
          var verified = flow != 'verification' && flow != 'pending-signin';
          String? challenge;
          String? factorVerifier;
          final auth = AuthViewModel(
            repository: HttpAuthRepository(
              sessionStore: store,
              service: AuthApiService(
                apiClient: ApiClient(
                  baseUrl: 'https://production.test',
                  tokenProvider: () => store.currentToken,
                  httpClient: MockClient((request) async {
                    requests.add(request);
                    final body = request.body.isEmpty
                        ? <String, dynamic>{}
                        : jsonDecode(request.body) as Map<String, dynamic>;
                    switch (request.url.path) {
                      case '/api/mobile/email-auth':
                        return flow == 'probe-down'
                            ? http.Response('{}', 503)
                            : http.Response('{"enabled":true}', 200);
                      case '/api/auth/sign-up/email':
                        expectSync(body['name'], '');
                        expectSync(body['email'], 'email@example.test');
                        return http.Response('{"token":null,"user":{}}', 200);
                      case '/api/auth/email-otp/verify-email':
                        verified = true;
                        return http.Response(
                          '{"status":true,"token":null,"user":{}}',
                          200,
                        );
                      case '/api/auth/email-otp/request-password-reset':
                        expectSync(body, {'email': 'email@example.test'});
                        return http.Response('{"success":true}', 200);
                      case '/api/auth/email-otp/reset-password':
                        expectSync(body, {
                          'email': 'email@example.test',
                          'otp': '012345',
                          'password': 'Replacement password 821!',
                        });
                        return http.Response('{"success":true}', 200);
                      case '/api/mobile/email-auth/sign-in':
                        expectSync(body.keys.toSet(), {
                          'email',
                          'password',
                          'code_challenge',
                          'code_challenge_method',
                        });
                        expectSync(body['code_challenge_method'], 'S256');
                        challenge = body['code_challenge'] as String;
                        expectSync(challenge, hasLength(43));
                        if (!verified) {
                          return http.Response(
                            '{"verification_required":true}',
                            200,
                          );
                        }
                        return http.Response(
                          flow == 'two-factor'
                              ? '{"two_factor_required":true,"challenge":"factor-challenge"}'
                              : '{"code":"email-code"}',
                          200,
                        );
                      case '/api/mobile/two-factor/verify':
                        expectSync(body['challenge'], 'factor-challenge');
                        expectSync(body['code'], 'backup-code-A9');
                        factorVerifier = body['code_verifier'] as String;
                        expectSync(
                          Pkce.deriveCodeChallenge(factorVerifier!),
                          challenge,
                        );
                        return http.Response('{"code":"factor-code"}', 200);
                      case '/api/mobile/oauth-token':
                        expectSync(
                          body['code'],
                          flow == 'two-factor' ? 'factor-code' : 'email-code',
                        );
                        final verifier = body['code_verifier'] as String;
                        expectSync(
                          Pkce.deriveCodeChallenge(verifier),
                          challenge,
                        );
                        if (factorVerifier != null) {
                          expectSync(verifier, factorVerifier);
                        }
                        return http.Response(
                          jsonEncode({
                            'token': 'email-token',
                            if (flow == 'two-factor')
                              'twoFactorProof': 'factor-proof',
                          }),
                          200,
                        );
                      case '/api/auth/get-session':
                        expectSync(
                          request.headers['authorization'],
                          'Bearer email-token',
                        );
                        if (flow == 'validation-failure') {
                          return http.Response('{}', 503);
                        }
                        return http.Response(
                          jsonEncode({
                            'user': {
                              'id': 'email-user',
                              'email': 'email@example.test',
                              'emailVerified': true,
                              'twoFactorEnabled': flow == 'two-factor',
                            },
                          }),
                          200,
                        );
                      default:
                        throw StateError(
                          'Unexpected auth request: ${request.url.path}',
                        );
                    }
                  }),
                ),
              ),
            ),
          );
          addTearDown(auth.dispose);
          await tester.pumpWidget(
            ChangeNotifierProvider.value(
              value: auth,
              child: MaterialApp(
                theme: AppTheme.light,
                home: ListenableBuilder(
                  listenable: auth,
                  builder: (_, _) => auth.status == AuthStatus.twoFactorPending
                      ? const TwoFactorScreen()
                      : const SignInScreen(),
                ),
              ),
            ),
          );
          await tester.pumpAndSettle();
          final entry = find.text('Continue with email');
          await tester.ensureVisible(entry);
          await tester.tap(entry);
          await tester.pumpAndSettle();
          if (flow == 'verification') {
            await tester.tap(find.text('Create an account'));
            await tester.pumpAndSettle();
          } else if (flow == 'reset') {
            await tester.tap(find.text('Forgot password?'));
            await tester.pumpAndSettle();
          }
          await tester.enterText(
            find.byKey(const Key('emailAddress')),
            'email@example.test',
          );
          if (flow != 'reset') {
            await tester.enterText(
              find.byKey(const Key('emailPassword')),
              'A local password 832!',
            );
          }
          await tester.ensureVisible(find.byKey(const Key('emailSubmit')));
          await tester.tap(find.byKey(const Key('emailSubmit')));
          await tester.pumpAndSettle();
          if (flow == 'verification' ||
              flow == 'pending-signin' ||
              flow == 'reset') {
            expect(store.currentToken, isNull);
            await tester.enterText(
              find.byKey(const Key('emailCode')),
              '012345',
            );
            await tester.pumpAndSettle();
            if (flow == 'reset') {
              expect(
                requests.any((r) => r.url.path.endsWith('/reset-password')),
                isFalse,
              );
              await tester.enterText(
                find.byKey(const Key('emailNewPassword')),
                'Replacement password 821!',
              );
              await tester.ensureVisible(find.byKey(const Key('emailSubmit')));
              await tester.tap(find.byKey(const Key('emailSubmit')));
              await tester.pumpAndSettle();
            }
          }
          if (flow == 'two-factor') {
            expect(store.currentToken, isNull);
            expect(auth.status, AuthStatus.twoFactorPending);
            await tester.enterText(find.byType(TextField), 'backup-code-A9');
            await tester.tap(find.text('Verify'));
            await tester.pumpAndSettle();
            expect(store.currentTwoFactorProof, 'factor-proof');
          }
          if (flow == 'verification' || flow == 'pending-signin') {
            expect(
              jsonDecode(
                requests
                    .singleWhere(
                      (request) => request.url.path.endsWith('/verify-email'),
                    )
                    .body,
              ),
              {'email': 'email@example.test', 'otp': '012345'},
            );
          }
          expect(
            auth.status,
            flow == 'validation-failure'
                ? AuthStatus.validationFailed
                : AuthStatus.authenticated,
          );
          expect(store.currentToken, 'email-token');
          expect(
            requests.where((r) => r.url.path == '/api/mobile/oauth-token'),
            hasLength(1),
          );
          expect(tester.takeException(), isNull);
        },
      );
    }
  });
}

const _offersEverything =
    '{"enabled":true,"providers":["google","github","apple",'
    '"unstoppable-domains"],"signUpClosed":false}';

final class _ProviderBrowser implements OAuthAuthenticator {
  _ProviderBrowser(this.outcome);
  final String outcome;
  Uri? start;
  @override
  Future<String?> authenticate({
    required String authorizeUrl,
    required String callbackUrl,
  }) async {
    start = Uri.parse(authorizeUrl);
    if (outcome == 'cancel') return null;
    return Uri.parse(callbackUrl)
        .replace(
          queryParameters: outcome == 'success'
              ? {'code': 'google-code'}
              : {
                  'error': outcome,
                  if (outcome == 'two_factor_required')
                    'challenge': 'google-challenge',
                },
        )
        .toString();
  }
}
