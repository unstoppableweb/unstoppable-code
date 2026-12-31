import 'package:flutter_secure_storage/flutter_secure_storage.dart';

abstract interface class SessionStore {
  String? get currentToken;

  String? get currentTwoFactorProof;

  Future<String?> read();

  Future<void> save(String token, {String? twoFactorProof});

  Future<void> clear();

  Future<void> reset();
}

final class SecureSessionStore implements SessionStore {
  SecureSessionStore({
    FlutterSecureStorage? storage,
    this.operationTimeout = const Duration(seconds: 8),
    this._reloadStorage,
  }) : _storage =
           storage ??
           const FlutterSecureStorage(
             aOptions: androidOptions,
             iOptions: iosOptions,
           );

  static const AndroidOptions androidOptions = AndroidOptions(
    migrateOnAlgorithmChange: true,
    migrateWithBackup: false,
    resetOnError: false,
  );

  static const IOSOptions iosOptions = IOSOptions(
    accessibility: KeychainAccessibility.first_unlock_this_device,
  );

  static const String _key = 'canopy.session_token';
  static const String _proofKey = 'canopy.two_factor_proof';

  final FlutterSecureStorage _storage;
  final Duration operationTimeout;
  final Future<void> Function()? _reloadStorage;
  String? _cached;
  String? _cachedProof;
  int _revision = 0;

  @override
  String? get currentToken => _cached;

  @override
  String? get currentTwoFactorProof => _cachedProof;

  @override
  Future<String?> read() => _readSaved(_revision).timeout(operationTimeout);

  Future<String?> _readSaved(int revision) async {
    final token = await _storage.read(key: _key);
    if (revision != _revision) return _cached;
    _cached = token;
    final proof = await _storage.read(key: _proofKey);
    if (revision == _revision) _cachedProof = proof;
    return _cached;
  }

  @override
  Future<void> save(String token, {String? twoFactorProof}) {
    ++_revision;
    _cached = token;
    _cachedProof = twoFactorProof;
    return _write(token, twoFactorProof).timeout(operationTimeout);
  }

  Future<void> _write(String token, String? twoFactorProof) async {
    await _storage.write(key: _key, value: token);
    if (twoFactorProof == null) {
      await _storage.delete(key: _proofKey);
    } else {
      await _storage.write(key: _proofKey, value: twoFactorProof);
    }
  }

  @override
  Future<void> clear() {
    _forget();
    return _delete().timeout(operationTimeout);
  }

  Future<void> _delete() async {
    await _storage.delete(key: _key);
    await _storage.delete(key: _proofKey);
  }

  @override
  Future<void> reset() {
    _forget();
    return _erase().timeout(operationTimeout);
  }

  Future<void> _erase() async {
    try {
      await _storage.deleteAll(
        aOptions: _storage.aOptions.copyWith(resetOnError: true),
      );
    } finally {
      await _reloadStorage?.call();
    }
    if (await _storage.read(key: _key) != null) {
      throw StateError('The saved sign-in is still in secure storage');
    }
  }

  void _forget() {
    ++_revision;
    _cached = null;
    _cachedProof = null;
  }
}

final class InMemorySessionStore implements SessionStore {
  InMemorySessionStore({String? initialToken, String? initialTwoFactorProof})
    : _cached = initialToken,
      _cachedProof = initialTwoFactorProof;

  String? _cached;
  String? _cachedProof;

  @override
  String? get currentToken => _cached;

  @override
  String? get currentTwoFactorProof => _cachedProof;

  @override
  Future<String?> read() async => _cached;

  @override
  Future<void> save(String token, {String? twoFactorProof}) async {
    _cached = token;
    _cachedProof = twoFactorProof;
  }

  @override
  Future<void> clear() async {
    _cached = null;
    _cachedProof = null;
  }

  @override
  Future<void> reset() => clear();
}
