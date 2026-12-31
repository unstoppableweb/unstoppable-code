import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:mobile/data/models/account_organizations.dart';
import 'package:mobile/data/models/auth_session.dart';
import 'package:mobile/data/models/auth_user.dart';
import 'package:mobile/data/models/session_failure.dart';
import 'package:mobile/data/models/sign_in_options.dart';
import 'package:mobile/data/models/social_provider.dart';
import 'package:mobile/data/models/social_sign_in_result.dart';
import 'package:mobile/data/models/workspace_context.dart';
import 'package:mobile/data/protocol/generated/organization.dart';
import 'package:mobile/data/repositories/auth_repository.dart';
import 'package:mobile/data/repositories/email_auth_repository.dart';
import 'package:mobile/data/services/api_client.dart';
import 'package:mobile/data/services/session_failure_classifier.dart';
import 'package:mobile/data/services/workspace_context_store.dart';

enum AuthStatus {
  unknown,

  unauthenticated,

  validationFailed,

  authenticating,

  twoFactorPending,

  authenticated,
}

enum SessionRecoveryStep { signInAgain, confirmReset, resetFailed }

final class AuthViewModel extends ChangeNotifier {
  AuthViewModel({
    required this.repository,
    this.loadOrganizations,
    this.workspaceContextStore,
    this.beforeSignOut,
    this.beforeSignInAgain,
    this.beforeStorageReset,
    this.onSessionFailure,
    this.recoveryCleanupTimeout = const Duration(seconds: 5),
    this.sessionValidationTimeout = const Duration(seconds: 30),
    this.organizationLoadTimeout = const Duration(seconds: 30),
  });

  final AuthRepository repository;

  final Duration sessionValidationTimeout;
  int _authGeneration = 0;
  bool _restoring = false;
  bool _revalidatingAuthenticationFailure = false;
  bool _disposed = false;

  bool _isCurrent(int generation) =>
      !_disposed && generation == _authGeneration;

  @override
  void dispose() {
    _disposed = true;
    ++_authGeneration;
    ++_orgLoadGeneration;
    super.dispose();
  }

  @override
  void notifyListeners() {
    if (!_disposed) super.notifyListeners();
  }

  final Future<AccountOrganizations> Function()? loadOrganizations;

  final WorkspaceContextStore? workspaceContextStore;

  final Future<void> Function()? beforeSignOut;

  final Future<void> Function()? beforeSignInAgain;
  final Future<void> Function()? beforeStorageReset;
  final SessionFailureReporter? onSessionFailure;
  final Duration recoveryCleanupTimeout;

  final Duration organizationLoadTimeout;

  AuthStatus _status = AuthStatus.unknown;
  SessionFailure? _sessionFailure;
  SessionRecoveryStep _recoveryStep = SessionRecoveryStep.signInAgain;
  bool _endingSession = false;
  AuthUser? _user;
  List<OrganizationSummary> _organizations = const [];
  String? _personalOrganizationId;
  String? _activeOrgId;

  String? _contextAccountId;
  Future<void> _contextWrites = Future.value();
  int _pendingContextWrites = 0;

  int _contextSelections = 0;
  bool _organizationsLoadFailed = false;
  bool _isLoadingOrganizations = false;
  int _orgLoadGeneration = 0;
  int? _lastOrgLoadStatusCode;
  String? _errorMessage;
  String? _pendingChallenge;
  String? _pendingVerifier;
  SignInOptions _signInOptions = SignInOptions.unknown;
  bool _signInOptionsFailed = false;
  int _emailEntryGeneration = 0;
  int _answeredEmailEntry = 0;
  bool _upgradingGuest = false;

  AuthStatus get status => _status;

  SessionFailure? get sessionFailure =>
      _status == AuthStatus.validationFailed ? _sessionFailure : null;

  SessionRecoveryStep get recoveryStep => _recoveryStep;

  AuthUser? get user => _user;

  bool get isGuest => _user?.isAnonymous ?? false;

  bool get hasAccount => _status == AuthStatus.authenticated && !isGuest;

  bool get emailEntryAvailable => _signInOptions.emailEnabled;

  SignInOptions get signInOptions => _signInOptions;

  bool get signInOptionsFailed => _signInOptionsFailed;

  EmailAuthRepository? get emailAuthRepository => switch (repository) {
    final EmailAuthRepository emailRepository => emailRepository,
    _ => null,
  };

  Future<void> loadEmailEntry() async {
    final emailRepository = emailAuthRepository;
    if (_disposed || emailRepository == null) return;
    final generation = ++_emailEntryGeneration;
    SignInOptions? options;
    try {
      options = await emailRepository.signInOptions();
    } catch (_) {
      options = null;
    }
    if (_disposed) return;
    if (options != null && generation > _answeredEmailEntry) {
      _answeredEmailEntry = generation;
      _signInOptions = options;
      _signInOptionsFailed = false;
      notifyListeners();
    } else if (options == null && generation == _emailEntryGeneration) {
      _signInOptionsFailed = true;
      notifyListeners();
    }
  }

  void dismissSignInOptionsFailure() {
    ++_emailEntryGeneration;
    if (!_signInOptionsFailed) return;
    _signInOptionsFailed = false;
    notifyListeners();
  }

  void refuseEmailEntry() {
    _answeredEmailEntry = ++_emailEntryGeneration;
    _signInOptionsFailed = false;
    _signInOptions = SignInOptions(
      emailEnabled: false,
      providers: _signInOptions.providers,
      signUpClosed: _signInOptions.signUpClosed,
    );
    notifyListeners();
  }

  bool get isSigningIn =>
      _status == AuthStatus.authenticating || _upgradingGuest;

  String? get activeOrgId => _activeOrgId;

  WorkspaceContext get workspaceContext => switch (_activeOrgId) {
    null => const WorkspaceContext.personal(),
    final organizationId => WorkspaceContext.organization(organizationId),
  };

  List<OrganizationSummary> get organizations => _organizations;

  String? get personalOrganizationId => _personalOrganizationId;

  bool get isPersonalActive =>
      _activeOrgId == null && _personalOrganizationId != null;

  OrganizationSummary? get activeOrganization {
    final id = _activeOrgId;
    if (id == null) return null;
    for (final org in _organizations) {
      if (org.id == id) return org;
    }
    return null;
  }

  bool get organizationsLoadFailed => _organizationsLoadFailed;

  bool get isLoadingOrganizations => _isLoadingOrganizations;

  String? get errorMessage => _errorMessage;

  Future<void> restore() async {
    if (_restoring || _endingSession || _disposed) return;
    final generation = ++_authGeneration;
    _restoring = true;
    _status = AuthStatus.unknown;
    notifyListeners();
    try {
      final session = await repository.restoreSession().timeout(
        sessionValidationTimeout,
      );
      if (!_isCurrent(generation)) return;
      await _applySession(session);
    } catch (error, stack) {
      if (!_isCurrent(generation)) return;
      _failValidation(error, stack);
    } finally {
      if (_isCurrent(generation)) {
        _restoring = false;
        notifyListeners();
      }
    }
  }

  void _failValidation(
    Object error,
    StackTrace stack, {
    SessionRecoveryStep step = SessionRecoveryStep.signInAgain,
  }) {
    _pendingChallenge = null;
    _pendingVerifier = null;
    final failure = _failureOf(error);
    onSessionFailure?.call(failure, stack);
    _sessionFailure = failure;
    _recoveryStep = step;
    _status = AuthStatus.validationFailed;
  }

  static SessionFailure _failureOf(Object error) =>
      error is SessionValidationException
      ? error.failure
      : classifySessionFailure(error);

  void clearError() {
    if (_errorMessage == null) return;
    _errorMessage = null;
    notifyListeners();
  }

  Future<void> signIn({required String email, required String password}) async {
    final generation = ++_authGeneration;
    _status = AuthStatus.authenticating;
    _errorMessage = null;
    notifyListeners();
    try {
      final session = await repository.signIn(email: email, password: password);
      if (!_isCurrent(generation)) return;
      await _applyAuthenticated(session);
    } on SessionValidationException catch (error, stack) {
      if (!_isCurrent(generation)) return;
      _failValidation(error, stack);
    } on AuthException catch (e) {
      if (!_isCurrent(generation)) return;
      _errorMessage = e.message;
      _status = AuthStatus.unauthenticated;
    } catch (_) {
      if (!_isCurrent(generation)) return;
      _errorMessage = 'Something went wrong. Please try again.';
      _status = AuthStatus.unauthenticated;
    } finally {
      notifyListeners();
    }
  }

  Future<void> signInWithSocial(SocialProvider provider) =>
      _runSocialSignIn(() => repository.signInWithSocial(provider));

  Future<void> signInWithApple() =>
      _runSocialSignIn(repository.signInWithApple);

  Future<void> acceptEmailSignIn(SocialSignInResult result) =>
      _runSocialSignIn(() async => result);

  Future<void> handleEmailSignInFailure(Object error) =>
      _runSocialSignIn(() => Future<SocialSignInResult?>.error(error));

  Future<void> _runSocialSignIn(
    Future<SocialSignInResult?> Function() signIn,
  ) async {
    final generation = ++_authGeneration;
    final upgrading = isGuest && _status == AuthStatus.authenticated;
    if (upgrading) {
      _upgradingGuest = true;
    } else {
      _status = AuthStatus.authenticating;
    }
    _errorMessage = null;
    notifyListeners();
    try {
      final result = await signIn();
      if (!_isCurrent(generation)) return;
      switch (result) {
        case null:
          _status = _signedOutStatus;
        case SocialSignInSuccess(:final session):
          if (upgrading) _status = AuthStatus.unknown;
          await _applyAuthenticated(session);
        case SocialSignInTwoFactorRequired(:final challenge, :final verifier):
          _pendingChallenge = challenge;
          _pendingVerifier = verifier;
          _status = AuthStatus.twoFactorPending;
      }
    } on SessionValidationException catch (error, stack) {
      if (!_isCurrent(generation)) return;
      _failValidation(error, stack);
    } on AuthException catch (e) {
      if (!_isCurrent(generation)) return;
      _errorMessage = e.message;
      await _settleFailedSignIn(upgrading: upgrading, generation: generation);
    } catch (_) {
      if (!_isCurrent(generation)) return;
      _errorMessage = 'Something went wrong. Please try again.';
      await _settleFailedSignIn(upgrading: upgrading, generation: generation);
    } finally {
      if (upgrading) _upgradingGuest = false;
      notifyListeners();
    }
  }

  Future<void> _settleFailedSignIn({
    required bool upgrading,
    required int generation,
  }) async {
    if (upgrading) {
      await _settleGuestUpgrade(generation);
    } else {
      _status = AuthStatus.unauthenticated;
    }
  }

  Future<void> _settleGuestUpgrade(int generation) async {
    final guestId = _user?.id;
    final AuthSession? session;
    try {
      session = await repository.restoreSession().timeout(
        sessionValidationTimeout,
      );
    } catch (error, stack) {
      if (_isCurrent(generation)) _failValidation(error, stack);
      return;
    }
    if (!_isCurrent(generation)) return;
    final user = session?.user;
    if (user != null && user.isAnonymous && user.id == guestId) {
      _status = AuthStatus.authenticated;
      return;
    }
    _status = AuthStatus.unknown;
    await _applySession(session);
  }

  AuthStatus get _signedOutStatus =>
      isGuest ? AuthStatus.authenticated : AuthStatus.unauthenticated;

  Future<void> refreshActiveOrg() => _reloadOrganizationsForUser();

  Future<void> reloadOrganizations() => _reloadOrganizationsForUser();

  Future<void> revalidateSessionAfterAuthenticationFailure() async {
    if (_disposed ||
        _status != AuthStatus.authenticated ||
        _upgradingGuest ||
        _endingSession ||
        _revalidatingAuthenticationFailure) {
      return;
    }
    final generation = _authGeneration;
    _revalidatingAuthenticationFailure = true;
    try {
      final session = await repository.restoreSession().timeout(
        sessionValidationTimeout,
      );
      if (!_isCurrent(generation) || _status != AuthStatus.authenticated) {
        return;
      }
      if (session == null) await signOut();
    } catch (_) {
    } finally {
      if (!_disposed) _revalidatingAuthenticationFailure = false;
    }
  }

  Future<void> _reloadOrganizationsForUser() async {
    final authGeneration = _authGeneration;
    final orgGeneration = _orgLoadGeneration + 1;
    await _loadOrgs();
    if (!_isCurrent(authGeneration) || orgGeneration != _orgLoadGeneration) {
      return;
    }
    if (_lastOrgLoadStatusCode == 401) {
      try {
        final session = await repository.restoreSession().timeout(
          sessionValidationTimeout,
        );
        if (!_isCurrent(authGeneration) ||
            orgGeneration != _orgLoadGeneration) {
          return;
        }
        if (session == null) {
          await signOut();
          return;
        }
      } catch (_) {}
    }
    notifyListeners();
  }

  Future<void> verifyTwoFactor(String code) async {
    final generation = ++_authGeneration;
    final challenge = _pendingChallenge;
    final verifier = _pendingVerifier;
    if (challenge == null || verifier == null) {
      cancelTwoFactor();
      return;
    }
    _errorMessage = null;
    notifyListeners();
    try {
      final session = await repository.completeTwoFactor(
        challenge: challenge,
        verifier: verifier,
        code: code,
      );
      if (!_isCurrent(generation)) return;
      await _applyAuthenticated(session);
    } on SessionValidationException catch (error, stack) {
      if (!_isCurrent(generation)) return;
      _failValidation(error, stack);
    } on AuthException catch (e) {
      if (!_isCurrent(generation)) return;
      _errorMessage = e.message;
    } catch (_) {
      if (!_isCurrent(generation)) return;
      _errorMessage = 'Something went wrong. Please try again.';
    } finally {
      notifyListeners();
    }
  }

  void cancelTwoFactor() {
    final generation = ++_authGeneration;
    _pendingChallenge = null;
    _pendingVerifier = null;
    _errorMessage = null;
    _status = _signedOutStatus;
    notifyListeners();
    if (!isGuest) return;
    _upgradingGuest = true;
    unawaited(
      _settleGuestUpgrade(generation).whenComplete(() {
        _upgradingGuest = false;
        notifyListeners();
      }),
    );
  }

  Future<void> _applyAuthenticated(AuthSession session) async {
    final generation = _authGeneration;
    _user = session.user;
    await _loadOrgs();
    if (!_isCurrent(generation)) return;
    _pendingChallenge = null;
    _pendingVerifier = null;
    _status = AuthStatus.authenticated;
  }

  Future<void> signInAgain() async {
    if (_status != AuthStatus.validationFailed) return;
    _status = AuthStatus.unknown;
    notifyListeners();
    final clearFailure = await _endSession(
      cleanUp: () => _cleanUp(beforeSignInAgain, limit: recoveryCleanupTimeout),
      clear: repository.discardSession,
    );
    if (clearFailure == null) {
      _status = AuthStatus.unauthenticated;
    } else {
      final (error, stack) = clearFailure;
      _failValidation(
        error,
        stack,
        step: _failureOf(error).timedOut
            ? SessionRecoveryStep.signInAgain
            : SessionRecoveryStep.confirmReset,
      );
    }
    notifyListeners();
  }

  void cancelStorageReset() {
    _recoveryStep = SessionRecoveryStep.signInAgain;
    notifyListeners();
  }

  Future<void> resetSecureStorage() async {
    if (_status != AuthStatus.validationFailed ||
        _recoveryStep != SessionRecoveryStep.confirmReset) {
      return;
    }
    ++_authGeneration;
    _endingSession = true;
    _status = AuthStatus.unknown;
    notifyListeners();
    await _cleanUp(beforeStorageReset, limit: recoveryCleanupTimeout);
    try {
      await repository.resetSecureStorage();
      _status = AuthStatus.unauthenticated;
    } catch (error, stack) {
      _failValidation(error, stack, step: SessionRecoveryStep.resetFailed);
    }
    _endingSession = false;
    notifyListeners();
  }

  Future<bool> signOut() async {
    final clearFailure = await _endSession(
      cleanUp: () => _cleanUp(beforeSignOut),
      clear: repository.signOut,
    );
    if (clearFailure == null) {
      _status = AuthStatus.unauthenticated;
    } else {
      _failValidation(clearFailure.$1, clearFailure.$2);
    }
    notifyListeners();
    return clearFailure == null;
  }

  Future<(Object, StackTrace)?> _endSession({
    required Future<void> Function() cleanUp,
    required Future<void> Function() clear,
  }) async {
    ++_authGeneration;
    ++_orgLoadGeneration;
    _endingSession = true;
    _restoring = false;
    _isLoadingOrganizations = false;
    await cleanUp();
    (Object, StackTrace)? clearFailure;
    try {
      await clear();
    } catch (error, stack) {
      clearFailure = (error, stack);
    }
    _user = null;
    _organizations = const [];
    _personalOrganizationId = null;
    _activeOrgId = null;
    _contextAccountId = null;
    _organizationsLoadFailed = false;
    _lastOrgLoadStatusCode = null;
    _errorMessage = null;
    _endingSession = false;
    return clearFailure;
  }

  Future<void> _cleanUp(
    Future<void> Function()? step, {
    Duration? limit,
  }) async {
    try {
      final cleanup = step?.call();
      await (limit == null ? cleanup : cleanup?.timeout(limit));
    } catch (error, stack) {
      onSessionFailure?.call(
        classifySessionFailure(
          error,
          stage: SessionFailureStage.signOutCleanup,
        ),
        stack,
      );
    }
  }

  Future<void> _applySession(AuthSession? session) async {
    final generation = _authGeneration;
    if (session != null) {
      _user = session.user;
      await _loadOrgs();
      if (!_isCurrent(generation)) return;
      _status = AuthStatus.authenticated;
    } else {
      _user = null;
      _organizations = const [];
      _personalOrganizationId = null;
      _activeOrgId = null;
      _contextAccountId = null;
      _organizationsLoadFailed = false;
      _status = AuthStatus.unauthenticated;
    }
  }

  Future<void> _loadOrgs() async {
    final loader = loadOrganizations;
    if (loader == null || isGuest) {
      _organizations = const [];
      _personalOrganizationId = null;
      _activeOrgId = null;
      _organizationsLoadFailed = false;
      return;
    }
    final generation = ++_orgLoadGeneration;
    _lastOrgLoadStatusCode = null;
    _setLoadingOrganizations(true);
    try {
      final account = await loader().timeout(organizationLoadTimeout);
      if (generation != _orgLoadGeneration) return;
      final orgs = account.organizations;
      final accountId = _user?.id;
      final restoring = accountId != _contextAccountId;
      final desired = restoring
          ? (await _readSavedContext(accountId))?.organizationId
          : _activeOrgId;
      if (generation != _orgLoadGeneration) return;
      final isMember = desired != null && orgs.any((o) => o.id == desired);
      _organizations = orgs;
      _personalOrganizationId = account.personalOrganizationId;
      _organizationsLoadFailed = false;
      _contextAccountId = accountId;
      _activeOrgId = isMember ? desired : null;
      if (!restoring && desired != null && !isMember) {
        unawaited(_saveContext(const WorkspaceContext.personal()));
      }
    } catch (error) {
      if (generation != _orgLoadGeneration) return;
      _organizations = const [];
      _personalOrganizationId = null;
      _activeOrgId = null;
      _contextAccountId = null;
      _organizationsLoadFailed = true;
      _lastOrgLoadStatusCode = error is ApiException ? error.statusCode : null;
    } finally {
      if (generation == _orgLoadGeneration) _setLoadingOrganizations(false);
    }
  }

  void _setLoadingOrganizations(bool loading) {
    if (_isLoadingOrganizations == loading) return;
    _isLoadingOrganizations = loading;
    notifyListeners();
  }

  void switchOrg(String orgId) {
    if (orgId == _activeOrgId) return;
    unawaited(selectWorkspaceContext(WorkspaceContext.organization(orgId)));
  }

  Future<WorkspaceContextSelection> selectWorkspaceContext(
    WorkspaceContext context,
  ) async {
    final organizationId = context.organizationId;
    if (organizationId != null &&
        !_organizations.any((o) => o.id == organizationId)) {
      return WorkspaceContextSelection.refused;
    }
    final selection = ++_contextSelections;
    if (organizationId != _activeOrgId) {
      _activeOrgId = organizationId;
      notifyListeners();
    }
    final saved = await _saveContext(context);
    if (selection != _contextSelections) {
      return WorkspaceContextSelection.superseded;
    }
    return saved
        ? WorkspaceContextSelection.saved
        : WorkspaceContextSelection.unsaved;
  }

  Future<WorkspaceContext?> _readSavedContext(String? accountId) async {
    final store = workspaceContextStore;
    if (store == null || accountId == null) return null;
    for (;;) {
      final writes = _contextWrites;
      if (_pendingContextWrites > 0) await writes;
      WorkspaceContext? saved;
      try {
        saved = await store.read(accountId);
      } catch (_) {
        saved = null;
      }
      if (identical(writes, _contextWrites)) return saved;
    }
  }

  Future<bool> _saveContext(WorkspaceContext context) {
    final store = workspaceContextStore;
    final accountId = _user?.id;
    if (store == null || accountId == null) return Future.value(true);
    _pendingContextWrites++;
    final write = _contextWrites.then((_) => store.write(accountId, context));
    _contextWrites = write
        .catchError((Object _) {})
        .whenComplete(() => _pendingContextWrites--);
    return write.then((_) => true, onError: (Object _) => false);
  }

  void applyProfileName(String name) {
    final user = _user;
    if (user == null) return;
    _user = AuthUser(
      id: user.id,
      email: user.email,
      emailVerified: user.emailVerified,
      name: name,
      image: user.image,
      role: user.role,
      status: user.status,
      twoFactorEnabled: user.twoFactorEnabled,
      createdAt: user.createdAt,
      updatedAt: user.updatedAt,
      isAnonymous: user.isAnonymous,
    );
    notifyListeners();
  }
}
