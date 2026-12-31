import 'package:computer_connect_core/computer_connect_core.dart';
import 'package:flutter/foundation.dart';

import '../desktop/relay_access.dart';
import 'failures.dart';

final class RustCoreClient {
  RustCoreClient(
    this._open, {
    required this.sessionToken,
    required this.twoFactorProof,
    required this.accountId,
    this.onOpened,
    this.onAdopted,
  }) {
    core.then<void>(
      (_) {},
      onError: (Object error) =>
          debugPrint('Computer connection core did not open: $error'),
    );
  }

  final Future<ComputerConnectCore> Function() _open;

  final void Function(ComputerConnectCore core)? onOpened;

  final void Function(String token)? onAdopted;
  ComputerConnectCore? _source;
  Future<ComputerConnectCore>? _last;

  Future<ComputerConnectCore> get core => _last = _open().then((core) {
    if (!_closed && !identical(_source, core)) {
      _source = core;
      onOpened?.call(core);
    }
    return core;
  });

  Future<ComputerConnectCore?> get opened async {
    try {
      return await _last;
    } catch (_) {
      return null;
    }
  }

  final String? Function() sessionToken, twoFactorProof;

  final String? Function() accountId;

  ({String token, String? proof, String? account})? _adopted;
  Future<void>? _adopting;
  bool _closed = false;

  Future<T> run<T>(Future<T> Function(ComputerConnectCore core) action) async {
    final ComputerConnectCore opened;
    try {
      opened = await core;
    } on CoreFailure {
      rethrow;
    } catch (_) {
      throw coreShutdown;
    }
    try {
      return await action(opened);
    } on StateError {
      throw coreShutdown;
    }
  }

  Future<void> adoptSession() async {
    while (true) {
      if (_closed) throw coreShutdown;
      final token = sessionToken();
      if (token == null || token.isEmpty) {
        await forgetSession();
        throw const DesktopRelayAccessException(401, code: 'unauthorized');
      }
      final proof = twoFactorProof();
      final current = (
        token: token,
        proof: proof?.isEmpty == true ? null : proof,
        account: accountId(),
      );
      if (_adopted == current) return;
      final pending = _adopting;
      if (pending != null) {
        await pending;
        continue;
      }
      final adopting = _adopt(current);
      _adopting = adopting;
      try {
        await adopting;
      } finally {
        if (identical(_adopting, adopting)) _adopting = null;
      }
      return;
    }
  }

  Future<void> forgetSession() async {
    final token = sessionToken();
    if (token != null && token.isNotEmpty) return;
    _adopted = null;
    try {
      await run((core) => core.auth.forget());
    } on CoreFailure catch (error) {
      debugPrint('Computer connection sign-out failed: ${error.code}');
    }
  }

  Future<void> _adopt(
    ({String token, String? proof, String? account}) session,
  ) async {
    final AuthSession result;
    try {
      result = await run(
        (core) => core.auth.adopt(
          token: session.token,
          twoFactorProof: session.proof,
          accountId: session.account,
        ),
      );
    } on CoreFailure catch (error) {
      debugPrint(
        'Computer connection sign-in check failed (${error.kind.name}, '
        '${error.code}); the next connection step checks it again.',
      );
      return;
    }
    if (result is AuthSession_SignedOut) {
      throw const DesktopRelayAccessException(401, code: 'unauthorized');
    }
    _adopted = session;
    onAdopted?.call(session.token);
  }

  Future<void> endSession(String? token) async {
    _closed = true;
    await _adopting;
    final source = await opened;
    final ending = _adopted?.token ?? token;
    if (source != null && ending != null) {
      await source.auth.forgetIfToken(token: ending);
    }
    _adopted = null;
  }

  void close() => _closed = true;
}
