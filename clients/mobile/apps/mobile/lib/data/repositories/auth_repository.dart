import 'package:flutter/services.dart';
import 'package:mobile/config/app_config.dart';
import 'package:mobile/data/models/apple_native_result.dart';
import 'package:mobile/data/models/auth_session.dart';
import 'package:mobile/data/models/auth_user.dart';
import 'package:mobile/data/models/session_failure.dart';
import 'package:mobile/data/models/sign_in_options.dart';
import 'package:mobile/data/models/social_provider.dart';
import 'package:mobile/data/models/social_sign_in_result.dart';
import 'package:mobile/data/services/api_client.dart';
import 'package:mobile/data/services/apple_credential_provider.dart';
import 'package:mobile/data/services/auth_api_service.dart';
import 'package:mobile/data/services/browser_capabilities.dart';
import 'package:mobile/data/services/oauth_authenticator.dart';
import 'package:mobile/data/services/pkce.dart';
import 'package:mobile/data/services/session_failure_classifier.dart';
import 'package:mobile/data/services/session_store.dart';
import 'package:mobile/data/services/email_auth_api_service.dart';
import 'package:mobile/data/repositories/email_auth_repository.dart';

class AuthException implements Exception {
  const AuthException(this.message);

  final String message;

  @override
  String toString() => 'AuthException: $message';
}

class SessionValidationException extends AuthException {
  const SessionValidationException([
    this.failure = const SessionFailure(SessionFailureStage.interrupted),
  ]) : super('Couldn’t verify your session. Please try again.');

  final SessionFailure failure;
}

abstract interface class AuthRepository {
  Future<AuthSession?> restoreSession();

  Future<AuthSession> signIn({required String email, required String password});

  Future<void> signOut();

  Future<void> discardSession();

  Future<void> resetSecureStorage();

  Future<SocialSignInResult?> signInWithSocial(SocialProvider provider);

  Future<SocialSignInResult?> signInWithApple();

  Future<AuthSession> completeTwoFactor({
    required String challenge,
    required String verifier,
    required String code,
  });
}

final class MockAuthRepository implements AuthRepository {
  MockAuthRepository({
    this.validPassword = 'password',
    this.latency = const Duration(milliseconds: 600),
  });

  final String validPassword;
  final Duration latency;

  AuthSession? _session;

  @override
  Future<AuthSession?> restoreSession() async {
    await Future<void>.delayed(latency);
    return _session;
  }

  @override
  Future<AuthSession> signIn({
    required String email,
    required String password,
  }) async {
    await Future<void>.delayed(latency);
    final trimmedEmail = email.trim();
    if (trimmedEmail.isEmpty || password != validPassword) {
      throw const AuthException('Invalid email or password');
    }
    final session = AuthSession(
      token: 'mock-session-token',
      user: AuthUser(
        id: 'mock-user',
        email: trimmedEmail,
        emailVerified: true,
        name: _nameFromEmail(trimmedEmail),
        image: null,
        role: 'DEVELOPER',
        status: 'ACTIVE',
        twoFactorEnabled: false,
        createdAt: '',
        updatedAt: '',
      ),
    );
    _session = session;
    return session;
  }

  @override
  Future<void> signOut() async {
    await Future<void>.delayed(const Duration(milliseconds: 100));
    _session = null;
  }

  @override
  Future<void> discardSession() => signOut();

  @override
  Future<void> resetSecureStorage() => signOut();

  @override
  Future<SocialSignInResult?> signInWithSocial(SocialProvider provider) async {
    await Future<void>.delayed(latency);
    final session = AuthSession(
      token: 'mock-${provider.wire}-token',
      user: AuthUser(
        id: 'mock-user',
        email: '${provider.wire}.user@example.com',
        emailVerified: true,
        name: provider.label,
        image: null,
        role: 'DEVELOPER',
        status: 'ACTIVE',
        twoFactorEnabled: false,
        createdAt: '',
        updatedAt: '',
      ),
    );
    _session = session;
    return SocialSignInSuccess(session);
  }

  @override
  Future<SocialSignInResult?> signInWithApple() async {
    await Future<void>.delayed(latency);
    final session = AuthSession(
      token: 'mock-${SocialProvider.apple.wire}-token',
      user: AuthUser(
        id: 'mock-user',
        email: '${SocialProvider.apple.wire}.user@example.com',
        emailVerified: true,
        name: SocialProvider.apple.label,
        image: null,
        role: 'DEVELOPER',
        status: 'ACTIVE',
        twoFactorEnabled: false,
        createdAt: '',
        updatedAt: '',
      ),
    );
    _session = session;
    return SocialSignInSuccess(session);
  }

  @override
  Future<AuthSession> completeTwoFactor({
    required String challenge,
    required String verifier,
    required String code,
  }) async {
    await Future<void>.delayed(latency);
    final session = _session;
    if (session == null) {
      throw const AuthException('Sign-in did not complete. Please try again.');
    }
    return session;
  }

  static String _nameFromEmail(String email) {
    final local = email.split('@').first;
    if (local.isEmpty) return 'User';
    return local[0].toUpperCase() + local.substring(1);
  }
}

final class HttpAuthRepository implements AuthRepository, EmailAuthRepository {
  HttpAuthRepository({
    required this.service,
    required this.sessionStore,
    this.oauthAuthenticator,
    this.validationTimeout = const Duration(seconds: 30),
    this.serverSignOutTimeout = const Duration(seconds: 5),
    this.onSessionFailure,
    this.appleCredentialProvider = const SignInWithAppleCredentialProvider(),
    this.browserCapabilities = const PlatformBrowserCapabilities(),
  });

  final Duration validationTimeout;
  final Duration serverSignOutTimeout;
  final SessionFailureReporter? onSessionFailure;
  int _generation = 0;

  final AuthApiService service;
  final SessionStore sessionStore;
  final OAuthAuthenticator? oauthAuthenticator;
  final BrowserCapabilities browserCapabilities;
  final AppleCredentialProvider appleCredentialProvider;

  late final EmailAuthApiService _emailAuth = EmailAuthApiService(
    apiClient: service.apiClient,
  );

  @override
  Future<SignInOptions> signInOptions() => _emailAuth.signInOptions();
  @override
  Future<void> signUpWithEmail(String email, String password) =>
      _emailAuth.signUp(email, password);
  @override
  Future<void> verifyEmailCode(String email, String code) =>
      _emailAuth.verify(email, code);
  @override
  Future<void> requestEmailPasswordReset(String email) =>
      _emailAuth.forgot(email);
  @override
  Future<void> resetEmailPassword(String email, String code, String password) =>
      _emailAuth.reset(email, code, password);

  @override
  void cancelEmailSignIn() {
    ++_generation;
  }

  @override
  Future<EmailSignInResult> signInWithEmail({
    required String email,
    required String password,
  }) async {
    final generation = ++_generation;
    final verifier = Pkce.generateCodeVerifier();
    final proof = await _emailAuth.signIn(
      email: email,
      password: password,
      codeChallenge: Pkce.deriveCodeChallenge(verifier),
    );
    if (generation != _generation) throw const SessionValidationException();
    return switch (proof) {
      EmailVerificationRequired() => const EmailSignInVerification(),
      EmailFactorChallenge(:final challenge) => EmailSignInComplete(
        SocialSignInTwoFactorRequired(challenge: challenge, verifier: verifier),
      ),
      EmailExchangeCode(:final code) => EmailSignInComplete(
        SocialSignInSuccess(
          await _exchangeAndPersist(code, verifier, generation),
        ),
      ),
    };
  }

  @override
  Future<AuthSession?> restoreSession() async {
    final generation = ++_generation;
    final token = await _stored(
      SessionFailureStage.storageRead,
      sessionStore.read,
    );
    if (generation != _generation) throw const SessionValidationException();
    if (token == null || token.isEmpty) return null;
    return _validate(token, generation);
  }

  Future<T> _stored<T>(
    SessionFailureStage stage,
    Future<T> Function() operation,
  ) async {
    try {
      return await operation();
    } catch (error, stack) {
      Error.throwWithStackTrace(
        SessionValidationException(classifySessionFailure(error, stage: stage)),
        stack,
      );
    }
  }

  Future<void> _clearStore() =>
      _stored(SessionFailureStage.storageClear, sessionStore.clear);

  Future<AuthSession?> _validate(String token, int generation) async {
    bool isCurrent() =>
        generation == _generation && sessionStore.currentToken == token;
    try {
      AuthUser? user;
      for (var attempt = 0; attempt < 2; attempt++) {
        try {
          user = await service.currentUser().timeout(validationTimeout);
        } on ApiException catch (error) {
          if (error.statusCode != 401) rethrow;
          user = null;
        }
        if (!isCurrent()) throw const SessionValidationException();
        if (user != null) break;

        if (attempt == 0) continue;
        await _clearStore();
        return null;
      }
      if (user == null) {
        throw const SessionValidationException();
      }
      if (user.twoFactorEnabled && sessionStore.currentTwoFactorProof == null) {
        await _clearStore();
        return null;
      }
      return AuthSession(token: token, user: user);
    } on SessionValidationException {
      rethrow;
    } catch (error, stack) {
      Error.throwWithStackTrace(
        SessionValidationException(classifySessionFailure(error)),
        stack,
      );
    }
  }

  @override
  Future<AuthSession> signIn({
    required String email,
    required String password,
  }) async {
    try {
      final result = await signInWithEmail(email: email, password: password);
      if (result case EmailSignInComplete(
        result: SocialSignInSuccess(:final session),
      )) {
        return session;
      }
      throw const AuthException(
        'Complete email verification or two-factor authentication to sign in.',
      );
    } on EmailAuthException catch (error) {
      throw AuthException(error.message);
    }
  }

  @override
  Future<void> signOut() => _signOut();

  @override
  Future<void> discardSession() => _signOut(limit: serverSignOutTimeout);

  Future<void> _signOut({Duration? limit}) async {
    ++_generation;
    if (sessionStore.currentToken != null) {
      try {
        final request = service.signOut();
        await (limit == null ? request : request.timeout(limit));
      } catch (error, stack) {
        onSessionFailure?.call(
          classifySessionFailure(
            error,
            stage: SessionFailureStage.serverSignOut,
          ),
          stack,
        );
      }
    }
    await _clearStore();
  }

  @override
  Future<void> resetSecureStorage() {
    ++_generation;
    return _stored(SessionFailureStage.storageReset, sessionStore.reset);
  }

  @override
  Future<SocialSignInResult?> signInWithSocial(SocialProvider provider) async {
    final generation = ++_generation;
    final authenticator = oauthAuthenticator;
    if (authenticator == null) {
      throw const AuthException('Social sign-in is not available.');
    }
    final verifier = Pkce.generateCodeVerifier();
    final challenge = Pkce.deriveCodeChallenge(verifier);
    final callbackUrl = await AppConfig.resolveOauthCallbackUrl(
      browserCapabilities,
    );
    final String? callback;
    try {
      callback = await authenticator.authenticate(
        authorizeUrl: _oauthStartUrl(provider, challenge, callbackUrl),
        callbackUrl: callbackUrl,
      );
    } on PlatformException catch (e) {
      throw AuthException(_messageForBrowserFailure(e));
    }
    try {
      if (callback == null) return null;
      final params = Uri.parse(callback).queryParameters;
      final error = params['error'];
      if (error != null) {
        if (error == 'access_denied') return null;
        if (error == 'two_factor_required') {
          final challengeToken = params['challenge'];
          if (challengeToken != null && challengeToken.isNotEmpty) {
            return SocialSignInTwoFactorRequired(
              challenge: challengeToken,
              verifier: verifier,
            );
          }
        }
        throw AuthException(_messageForOAuthError(error));
      }
      final code = params['code'];
      if (code == null || code.isEmpty) {
        throw const AuthException(
          'Sign-in did not complete. Please try again.',
        );
      }
      final session = await _exchangeAndPersist(code, verifier, generation);
      return SocialSignInSuccess(session);
    } on ApiException catch (e) {
      throw AuthException(_messageForStatus(e.statusCode));
    }
  }

  @override
  Future<SocialSignInResult?> signInWithApple() async {
    final generation = ++_generation;
    final verifier = Pkce.generateCodeVerifier();
    final challenge = Pkce.deriveCodeChallenge(verifier);
    final rawNonce = Pkce.generateCodeVerifier();
    final hashedNonce = Pkce.sha256Hex(rawNonce);
    try {
      final credential = await appleCredentialProvider.getCredential(
        nonce: hashedNonce,
      );
      if (credential == null) return null;
      final result = await service.appleNativeSignIn(
        identityToken: credential.identityToken,
        nonce: rawNonce,
        codeChallenge: challenge,
        name: credential.fullName,
      );
      return switch (result) {
        AppleNativeTwoFactor(:final challenge) => SocialSignInTwoFactorRequired(
          challenge: challenge,
          verifier: verifier,
        ),
        AppleNativeCode(:final code) => SocialSignInSuccess(
          await _exchangeAndPersist(code, verifier, generation),
        ),
      };
    } on ApiException catch (e) {
      throw AuthException(_messageForStatus(e.statusCode));
    }
  }

  @override
  Future<AuthSession> completeTwoFactor({
    required String challenge,
    required String verifier,
    required String code,
  }) async {
    final generation = ++_generation;
    try {
      final exchangeCode = await service.verifyTwoFactor(
        challenge: challenge,
        verifier: verifier,
        code: code,
      );
      return await _exchangeAndPersist(exchangeCode, verifier, generation);
    } on ApiException catch (e) {
      throw AuthException(_messageForTwoFactorStatus(e.statusCode));
    }
  }

  Future<AuthSession> _exchangeAndPersist(
    String code,
    String verifier,
    int generation,
  ) async {
    if (generation != _generation) throw const SessionValidationException();
    final exchange = await service.exchangeOAuthCode(
      code: code,
      codeVerifier: verifier,
    );
    if (generation != _generation) throw const SessionValidationException();
    await _stored(
      SessionFailureStage.storageWrite,
      () => sessionStore.save(
        exchange.token,
        twoFactorProof: exchange.twoFactorProof,
      ),
    );
    final session = await _validate(exchange.token, generation);
    if (session == null) {
      throw const AuthException('Sign-in did not complete. Please try again.');
    }
    return session;
  }

  static String _oauthStartUrl(
    SocialProvider provider,
    String codeChallenge,
    String callbackUrl,
  ) =>
      '${AppConfig.apiBaseUrl}/api/mobile/oauth-start'
      '?provider=${provider.wire}'
      '&redirect=${Uri.encodeComponent(callbackUrl)}'
      '&code_challenge=$codeChallenge';

  static String _messageForBrowserFailure(PlatformException error) {
    if (error.code == 'NO_BROWSER') {
      return 'No browser is available to complete sign-in. Please install a '
          'browser and try again.';
    }
    return 'Your browser could not complete sign-in. Please make sure it is '
        'up to date, then try again.';
  }

  static String _messageForOAuthError(String error) {
    switch (error.toLowerCase()) {
      case 'two_factor_required':
        return 'Two-factor authentication is not yet supported in the app. '
            'Please sign in on the web for now.';
      case 'provider_unavailable':
        return 'This sign-in method is currently unavailable. Please try another method.';
      case 'invalid_flow':
        return 'Sign-in timed out or was interrupted. Please try again.';
      case 'no_session':
        return 'Sign-in did not complete. Please try again.';
      case 'sign_up_closed':
        return signUpClosedMessage;
      default:
        return 'Could not sign in. Please try again.';
    }
  }

  static String _messageForStatus(int statusCode) {
    if (statusCode == 401 || statusCode == 403) {
      return 'Invalid email or password';
    }
    return 'Could not sign in. Please try again.';
  }

  static String _messageForTwoFactorStatus(int statusCode) {
    if (statusCode == 429) {
      return 'Too many attempts. Please wait a moment and try again.';
    }
    if (statusCode == 400 || statusCode == 401) {
      return 'That code was not valid. Please try again.';
    }
    return 'Could not verify the code. Please try again.';
  }
}
