import 'dart:async';

import 'package:computer_connect_core/computer_connect_core.dart';
import 'package:flutter/foundation.dart';
import 'package:mobile/data/models/live_share.dart';
import 'package:mobile/ui/core/proxied_page/proxied_page_storage.dart';
import 'package:mobile/ui/features/live_share/live_share_ports.dart';

enum LiveShareOpenProblem { unavailable, failed }

final class LiveShareViewerModel extends ChangeNotifier {
  LiveShareViewerModel({
    required this.share,
    required this._open,
    required this._storage,
  });

  final SharedLiveShare share;
  final LiveShareOpener _open;
  final ProxiedPageStorage _storage;

  LiveShareViewHandle? _handle;
  StreamSubscription<LiveShareViewState>? _states;
  LiveShareViewState? _state;
  LiveShareProxyView? _proxy;
  LiveShareOpenProblem? _problem;
  bool _browserSupported = false;
  bool _routed = false;

  bool _claimed = false;
  bool _disposed = false;
  bool _closed = false;

  LiveShareViewState? get state => _state;
  LiveShareOpenProblem? get problem => _problem;
  bool get opening => _state == null && _problem == null;

  bool get ended => _problem != null || (_state?.status.ended ?? false);

  bool get browserUnsupported => !opening && !_browserSupported;

  LiveShareProxyView? get proxy =>
      _routed && !(_state?.status.ended ?? true) ? _proxy : null;

  Future<void> start() async {
    try {
      _browserSupported = await _storage.supported();
      final handle = await _open(share.grantId, share.hostDeviceId);
      if (_disposed) {
        handle.close();
        return;
      }
      _handle = handle;
      _proxy = handle.proxy();
      if (_browserSupported) {
        try {
          _claimed = true;
          await _storage.route(_proxy!);
          _routed = true;
        } on Object catch (error) {
          debugPrint('Live share: page view route failed: $error');
          _browserSupported = false;
        }
      }
      if (_disposed) return;
      _states = handle.states().listen(_receive);
    } on CoreFailure catch (failure) {
      _fail(
        failure.code == 'capability_unavailable' ||
                failure.code == 'not_signed_in'
            ? LiveShareOpenProblem.unavailable
            : LiveShareOpenProblem.failed,
      );
    } on Object catch (error) {
      debugPrint('Live share: open failed: $error');
      _fail(LiveShareOpenProblem.failed);
    }
  }

  void _fail(LiveShareOpenProblem problem) {
    if (_disposed) return;
    _problem = problem;
    notifyListeners();
  }

  void _receive(LiveShareViewState state) {
    if (_disposed) return;
    final ended = state.status.ended && !(_state?.status.ended ?? false);
    _state = state;
    if (ended) _close();
    notifyListeners();
  }

  void follow() => _handle?.follow();
  void show(String tabId) => _handle?.show(tabId);

  Future<LiveShareFileView> readPage(String tabId) {
    final handle = _handle;
    if (handle == null) {
      return Future.error(StateError('The live share view is not open.'));
    }
    return handle.readPage(tabId);
  }

  void _close() {
    if (_closed) return;
    _closed = true;
    _handle?.close();
    final proxy = _proxy;
    if (_claimed && proxy != null) unawaited(_quietly(_storage.wipe(proxy)));
  }

  Future<void> _quietly(Future<void> step) => step.catchError((Object error) {
    debugPrint('Live share: page view storage failed: $error');
  });

  @override
  void dispose() {
    _disposed = true;
    unawaited(_states?.cancel());
    _close();
    final proxy = _proxy;
    if (_claimed && proxy != null) {
      unawaited(_quietly(_storage.release(proxy)));
    }
    super.dispose();
  }
}

extension on LiveShareStatus {
  bool get ended => switch (this) {
    LiveShareStatus.removed ||
    LiveShareStatus.unavailable ||
    LiveShareStatus.unsupported => true,
    _ => false,
  };
}
