import 'dart:async';
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:mobile/config/api_environment.dart';
import 'package:mobile/app/session_failure_reports.dart';
import 'package:mobile/config/app_config.dart';
import 'package:mobile/data/repositories/auth_repository.dart';
import 'package:mobile/data/services/api_client.dart';
import 'package:mobile/data/services/auth_api_service.dart';
import 'package:mobile/data/services/oauth_authenticator.dart';
import 'package:mobile/data/services/session_store.dart';
import 'package:mobile/main.dart' show AuthGate;
import 'package:mobile/services/crash_reporting.dart';
import 'package:mobile/ui/core/theme.dart';
import 'package:mobile/ui/features/auth/view_models/auth_view_model.dart';
import 'package:provider/provider.dart';

const _tokenKey = 'canopy.session_token';
const _proofKey = 'canopy.two_factor_proof';
const _pairingKey = 'computer-connect-rust.wrapping-key.v1';
const _signInAgain = ValueKey('session-sign-in-again');
const _resetStorage = ValueKey('session-reset-storage');
const _cancelReset = ValueKey('session-cancel-reset');
const _errorCode = ValueKey('session-error-code');
const _savedData = {_tokenKey: 'saved-token', _pairingKey: 'pairing'};

void main() {
  late _Phone phone;

  setUp(() {
    AppConfig.configureEnvironmentController(
      ApiEnvironmentController(
        productionBaseUrl: 'https://production.test',
        stagingBaseUrl: 'https://staging.test',
        initialEnvironment: ApiEnvironment.production,
        preferenceStore: InMemoryApiEnvironmentPreferenceStore(),
      ),
    );
    phone = _Phone();
  });

  testWidgets(
    'resets unreadable storage only once confirmed and restores the new sign-in',
    (tester) async {
      phone.lostKey = true;
      await phone.launch(tester);

      expect(phone.status, AuthStatus.validationFailed);
      expect(_codeOn(tester), 'Error code: STORAGE_READ / AEADBadTagException');
      expect(phone.reports, hasLength(1));
      expect(phone.reports.single, contains('InvalidKeyException'));
      expect(phone.reports.single, isNot(contains('saved-token')));

      await tester.tap(find.byKey(_signInAgain));
      await tester.pumpAndSettle();
      expect(phone.status, AuthStatus.validationFailed);
      expect(_codeOn(tester), startsWith('Error code: STORAGE_CLEAR'));
      expect(find.textContaining('pair your computers again'), findsOneWidget);
      expect(find.byKey(_signInAgain), findsNothing);
      await phone.resume(tester);
      expect(find.byKey(_resetStorage), findsOneWidget);
      expect(phone.changes, isEmpty);
      expect(phone.pairingClosed, 0);

      await tester.tap(find.byKey(_resetStorage));
      await tester.pumpAndSettle();
      expect(phone.status, AuthStatus.unauthenticated);
      expect(phone.changes, ['deleteAll']);
      expect(phone.pairingClosed, 1);
      expect(phone.data, isEmpty);

      await _signIn(tester);
      expect(phone.status, AuthStatus.authenticated);
      phone.data[_pairingKey] = 'new-pairing';

      await phone.launch(tester);
      expect(phone.status, AuthStatus.authenticated);
      expect(phone.token, 'new-token');
      expect(phone.data, {_tokenKey: 'new-token', _pairingKey: 'new-pairing'});
    },
  );

  testWidgets('keeps everything when the reset is cancelled', (tester) async {
    phone.lostKey = true;
    await phone.launch(tester);
    await tester.tap(find.byKey(_signInAgain));
    await tester.pumpAndSettle();

    await tester.tap(find.byKey(_cancelReset));
    await tester.pumpAndSettle();
    expect(phone.status, AuthStatus.validationFailed);
    expect(find.byKey(_signInAgain), findsOneWidget);
    expect(phone.data, _savedData);
    expect(phone.changes, isEmpty);

    phone.lostKey = false;
    await phone.resume(tester);
    expect(phone.status, AuthStatus.authenticated);
    expect(phone.token, 'saved-token');
  });

  for (final (platform, advice, wrongAdvice) in [
    (TargetPlatform.android, 'clear its storage', 'iPhone'),
    (TargetPlatform.iOS, 'Restart your iPhone', 'clear its storage'),
  ]) {
    testWidgets('says what to do when the reset fails on ${platform.name}', (
      tester,
    ) async {
      phone.storageFails = true;
      await phone.launch(tester, platform: platform);
      await tester.tap(find.byKey(_signInAgain));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(_resetStorage));
      await tester.pumpAndSettle();

      expect(phone.status, AuthStatus.validationFailed);
      expect(_codeOn(tester), startsWith('Error code: STORAGE_RESET'));
      expect(find.textContaining(advice), findsOneWidget);
      expect(find.textContaining(wrongAdvice), findsNothing);
      expect(
        [for (final report in phone.reports) report.split(' ')[1]],
        ['STORAGE_READ', 'STORAGE_CLEAR', 'STORAGE_RESET'],
      );
      expect(phone.data, _savedData);

      phone.storageFails = false;
      await tester.tap(find.byKey(_signInAgain));
      await tester.pumpAndSettle();
      expect(phone.status, AuthStatus.unauthenticated);
      expect(phone.data, {_pairingKey: 'pairing'});
    });
  }

  testWidgets('does not trust a reset that left the sign-in behind', (
    tester,
  ) async {
    phone.deletesFail = true;
    phone.resetDoesNothing = true;
    await phone.launch(tester);
    expect(await phone.signOut(), isFalse);
    await tester.pumpAndSettle();
    expect(_codeOn(tester), startsWith('Error code: STORAGE_CLEAR'));

    await tester.tap(find.byKey(_signInAgain));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(_resetStorage));
    await tester.pumpAndSettle();
    expect(phone.status, AuthStatus.validationFailed);
    expect(_codeOn(tester), startsWith('Error code: STORAGE_RESET'));
  });

  testWidgets('keeps a new sign-in that cannot be read after a reset', (
    tester,
  ) async {
    phone.lostKey = true;
    await phone.launch(tester);
    await tester.tap(find.byKey(_signInAgain));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(_resetStorage));
    await tester.pumpAndSettle();
    await _signIn(tester);
    expect(phone.status, AuthStatus.authenticated);

    phone.readsFail = true;
    await phone.launch(tester);
    expect(phone.status, AuthStatus.validationFailed);
    expect(_codeOn(tester), startsWith('Error code: STORAGE_READ'));
    expect(phone.data, {_tokenKey: 'new-token'});
  });

  testWidgets('does not open the app with a sign-in it could not save', (
    tester,
  ) async {
    await phone.launch(tester);
    expect(await phone.signOut(), isTrue);
    await tester.pumpAndSettle();
    phone.storageFails = true;
    await _signIn(tester);
    expect(phone.status, AuthStatus.validationFailed);
    expect(_codeOn(tester), startsWith('Error code: STORAGE_WRITE'));

    phone.storageFails = false;
    await tester.tap(find.byKey(_signInAgain));
    await tester.pumpAndSettle();
    await _signIn(tester);
    expect(phone.status, AuthStatus.authenticated);
  });

  testWidgets('reports a failure once crash reports are turned on', (
    tester,
  ) async {
    phone.server = (_) async => throw http.ClientException('offline');
    phone.crashReportsOn = false;
    await phone.launch(tester);
    expect(phone.reports, isEmpty);

    phone.crashReportsOn = true;
    await phone.resume(tester);
    await phone.resume(tester);
    expect(phone.reports.single, contains('NETWORK'));
  });

  testWidgets('keeps the session until the sign-out cleanup is done', (
    tester,
  ) async {
    await phone.launch(tester);
    final cleanup = Completer<void>();
    phone.cleanup = cleanup.future;

    final signedOut = phone.signOut();
    await tester.pump(const Duration(minutes: 1));
    expect(phone.token, 'saved-token');
    expect(phone.data, _savedData);

    cleanup.complete();
    await tester.pumpAndSettle();
    expect(await signedOut, isTrue);
    expect(phone.status, AuthStatus.unauthenticated);
    expect(phone.data, {_pairingKey: 'pairing'});
  });

  testWidgets('leaves recovery when neither cleanup nor the server answers', (
    tester,
  ) async {
    phone.server = (request) => request.url.path == '/api/mobile/email-auth'
        ? _healthyServer(request)
        : Completer<http.Response>().future;
    phone.recoveryCleanup = Completer<void>().future;
    await phone.launch(tester);
    expect(phone.status, AuthStatus.validationFailed);

    await tester.tap(find.byKey(_signInAgain));
    await tester.pump(const Duration(seconds: 5));
    await tester.pump(const Duration(seconds: 5));
    await tester.pumpAndSettle();
    expect(phone.status, AuthStatus.unauthenticated);
    expect(phone.data, {_pairingKey: 'pairing'});
  });

  testWidgets('stays signed out when the app resumes during Sign in again', (
    tester,
  ) async {
    phone.server = (_) async => throw http.ClientException('offline');
    phone.recoveryCleanup = Completer<void>().future;
    await phone.launch(tester);
    phone.server = _healthyServer;
    phone.statuses.clear();

    await tester.tap(find.byKey(_signInAgain));
    await phone.resume(tester);

    expect(phone.statuses, [AuthStatus.unknown, AuthStatus.unauthenticated]);
    expect(phone.data, {_pairingKey: 'pairing'});
  });

  testWidgets('offers no reset when storage never answers', (tester) async {
    phone.storageStalls = true;
    await phone.launch(tester);
    expect(_codeOn(tester), 'Error code: STORAGE_READ / TimeoutException');

    await tester.tap(find.byKey(_signInAgain));
    await tester.pump(const Duration(seconds: 8));
    await tester.pumpAndSettle();
    expect(_codeOn(tester), 'Error code: STORAGE_CLEAR / TimeoutException');
    expect(find.byKey(_resetStorage), findsNothing);
    expect(find.byKey(_signInAgain), findsOneWidget);
  });

  for (final (name, server, code) in <(String, _Server, String)>[
    (
      'no connection',
      (_) async => throw http.ClientException('offline'),
      'NETWORK',
    ),
    ('a timeout', (_) => Completer<http.Response>().future, 'TIMEOUT'),
    (
      'a server error',
      (_) async => http.Response('{"error":"secret-body"}', 503),
      'HTTP_503',
    ),
    (
      'a malformed response',
      (_) async => http.Response('secret-body', 200),
      'BAD_RESPONSE',
    ),
  ]) {
    testWidgets('keeps the sign-in through $name and recovers on resume', (
      tester,
    ) async {
      phone.server = server;
      await phone.launch(tester);

      expect(phone.status, AuthStatus.validationFailed);
      expect(_codeOn(tester), startsWith('Error code: $code'));
      expect(phone.reports.single, contains(code));
      expect(phone.reports.single, isNot(contains('secret-body')));
      expect(phone.data[_tokenKey], 'saved-token');

      await phone.resume(tester);
      expect(phone.status, AuthStatus.validationFailed);
      expect(phone.reports, hasLength(1));
      expect(phone.data[_tokenKey], 'saved-token');

      phone.server = _healthyServer;
      await phone.resume(tester);
      expect(phone.status, AuthStatus.authenticated);
      expect(phone.token, 'saved-token');
      expect(phone.changes, isEmpty);
    });
  }

  for (final (name, stalls) in [('fails', false), ('never answers', true)]) {
    testWidgets('tells the server to sign out when the proof read $name', (
      tester,
    ) async {
      final requests = <String>[];
      phone.server = (request) {
        requests.add('${request.url.path} ${request.headers['authorization']}');
        return _healthyServer(request);
      };
      phone.proofReadFails = !stalls;
      phone.proofReadStalls = stalls;
      await phone.launch(tester);
      expect(phone.status, AuthStatus.validationFailed);
      expect(_codeOn(tester), startsWith('Error code: STORAGE_READ'));
      expect(requests, isEmpty);

      await tester.tap(find.byKey(_signInAgain));
      await tester.pumpAndSettle();
      expect(requests.first, '/api/auth/sign-out Bearer saved-token');
      expect(phone.status, AuthStatus.unauthenticated);
      expect(phone.token, isNull);
      expect(phone.data, {_pairingKey: 'pairing'});
    });
  }

  testWidgets('clears the saved sign-in when offline only on Sign in again', (
    tester,
  ) async {
    phone.server = (_) async => throw http.ClientException('offline');
    await phone.launch(tester);
    expect(phone.changes, isEmpty);

    await tester.tap(find.byKey(_signInAgain));
    await tester.pumpAndSettle(const Duration(seconds: 1));

    expect(phone.status, AuthStatus.unauthenticated);
    expect(phone.data, {_pairingKey: 'pairing'});
  });
}

typedef _Server = Future<http.Response> Function(http.Request request);

Future<http.Response> _healthyServer(http.Request request) async =>
    switch (request.url.path) {
      '/api/mobile/email-auth' => http.Response('{"enabled":false}', 200),
      '/api/mobile/oauth-token' => http.Response('{"token":"new-token"}', 200),
      _ => http.Response(
        jsonEncode({
          'user': {'id': 'user', 'email': 'user@example.test'},
        }),
        200,
      ),
    };

String? _codeOn(WidgetTester tester) =>
    tester.widget<Text>(find.byKey(_errorCode)).data;

Future<void> _signIn(WidgetTester tester) async {
  final button = find.text('Continue with Google');
  await tester.ensureVisible(button);
  await tester.tap(button);
  await tester.pumpAndSettle();
}

final class _Phone {
  _Phone() {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(
          const MethodChannel('plugins.it_nomads.com/flutter_secure_storage'),
          _secureStorage,
        );
  }

  final Map<String, String> data = {..._savedData};
  final List<String> changes = [];
  final FakeCrashReporter _crashReporter = FakeCrashReporter();
  bool lostKey = false;
  bool storageFails = false;
  bool storageStalls = false;
  bool deletesFail = false;
  bool resetDoesNothing = false;
  bool readsFail = false;
  bool proofReadFails = false;
  bool proofReadStalls = false;
  bool _erasesOnError = false;
  bool crashReportsOn = true;
  int pairingClosed = 0;
  _Server server = _healthyServer;
  Future<void>? cleanup;
  Future<void>? recoveryCleanup;
  final List<AuthStatus> statuses = [];
  late SecureSessionStore _store;
  late AuthViewModel _auth;

  AuthStatus get status => _auth.status;
  String? get token => _store.currentToken;
  List<String> get reports => [
    for (final report in _crashReporter.errors) '${report.error}',
  ];

  Future<bool> signOut() => _auth.signOut();

  Future<Object?> _secureStorage(MethodCall call) async {
    if (storageStalls) return Completer<Object?>().future;
    final Map<Object?, Object?> arguments = call.arguments;
    final key = arguments['key'];
    final options = arguments['options'];
    final readsProof = call.method == 'read' && key == _proofKey;
    if (readsProof && proofReadStalls) return Completer<Object?>().future;
    final resets =
        call.method == 'deleteAll' &&
        options is Map &&
        (options['resetOnError'] == 'true');
    if (resets && !storageFails) {
      lostKey = false;
      _erasesOnError = true;
    }
    if (call.method == 'read' && readsFail && _erasesOnError) {
      data.remove(key);
      return null;
    }
    if (storageFails ||
        lostKey ||
        (readsProof && proofReadFails) ||
        (deletesFail && call.method == 'delete') ||
        (readsFail && call.method == 'read')) {
      throw PlatformException(
        code: 'Exception encountered',
        message: call.method,
        details:
            'java.security.InvalidKeyException: saved-token\n'
            '\tat com.example.Cipher.unwrap(Cipher.java:12)\n'
            'Caused by: javax.crypto.AEADBadTagException\n',
      );
    }
    if (call.method != 'read') changes.add([call.method, ?key].join(' '));
    switch (call.method) {
      case 'read':
        return data[key];
      case 'write':
        data['$key'] = '${arguments['value']}';
      case 'delete':
        data.remove(key);
      case 'deleteAll':
        if (!resetDoesNothing) data.clear();
      default:
        throw UnimplementedError(call.method);
    }
    return null;
  }

  Future<void> launch(
    WidgetTester tester, {
    TargetPlatform platform = TargetPlatform.android,
  }) async {
    tester.view.physicalSize = const Size(390, 844);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    final report = SessionFailureReports(
      _crashReporter,
      isEnabled: () => crashReportsOn,
    ).record;
    final store = _store = SecureSessionStore(
      reloadStorage: () async => _erasesOnError = false,
    );
    final auth = _auth = AuthViewModel(
      onSessionFailure: report,
      beforeSignOut: () async => cleanup,
      beforeSignInAgain: () async => recoveryCleanup,
      beforeStorageReset: () async => pairingClosed++,
      repository: HttpAuthRepository(
        sessionStore: store,
        oauthAuthenticator: _Browser(),
        onSessionFailure: report,
        service: AuthApiService(
          apiClient: ApiClient(
            baseUrl: 'https://production.test',
            tokenProvider: () => store.currentToken,
            httpClient: MockClient((request) => server(request)),
          ),
        ),
      ),
    );
    addTearDown(auth.dispose);
    auth.addListener(() {
      if (statuses.lastOrNull != auth.status) statuses.add(auth.status);
    });
    await tester.pumpWidget(
      ChangeNotifierProvider.value(
        key: UniqueKey(),
        value: auth,
        child: MaterialApp(
          theme: AppTheme.light.copyWith(platform: platform),
          home: Consumer<AuthViewModel>(
            builder: (_, auth, _) => auth.status == AuthStatus.authenticated
                ? const Text('Signed in')
                : const AuthGate(),
          ),
        ),
      ),
    );
    unawaited(auth.restore());
    await _settle(tester);
  }

  Future<void> resume(WidgetTester tester) async {
    for (final state in [
      AppLifecycleState.inactive,
      AppLifecycleState.hidden,
      AppLifecycleState.paused,
      AppLifecycleState.hidden,
      AppLifecycleState.inactive,
      AppLifecycleState.resumed,
    ]) {
      tester.binding.handleAppLifecycleStateChanged(state);
    }
    await _settle(tester);
  }

  Future<void> _settle(WidgetTester tester) async {
    await tester.pump();
    await tester.pump(const Duration(seconds: 1));
    await tester.pump(const Duration(seconds: 31));
    await tester.pumpAndSettle();
    expect(tester.takeException(), isNull);
  }
}

final class _Browser implements OAuthAuthenticator {
  @override
  Future<String?> authenticate({
    required String authorizeUrl,
    required String callbackUrl,
  }) async => '$callbackUrl?code=browser-code';
}
