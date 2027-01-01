import 'dart:async';

import 'package:computer_connect_core/computer_connect_core.dart';
import 'package:flutter/foundation.dart';

import 'preview_ports.dart';
import 'preview_servers.dart';

enum PreviewPhase {
  opening,
  open,
  off,
  unavailable,
  unsupported,
  failed,
  ended,
}

final class ComputerPreviewModel extends ChangeNotifier {
  ComputerPreviewModel({
    required this._preview,
    required this.projectId,
    required this.worktreeId,
  });

  final ComputerPreview _preview;
  final String projectId;
  final String worktreeId;

  PreviewPhase _phase = PreviewPhase.opening;
  PreviewHandle? _handle;
  LiveShareProxyView? _proxy;
  bool _claimed = false;
  bool _disposed = false;
  bool _closed = false;
  bool _starting = false;

  List<PreviewServer> _servers = const [];
  bool _loadingServers = false;
  bool _serversFailed = false;
  String? _url;
  int _reloads = 0;

  PreviewPhase get phase => _phase;

  LiveShareProxyView? get proxy => _phase == PreviewPhase.open ? _proxy : null;

  List<PreviewServer> get servers => _servers;
  bool get loadingServers => _loadingServers;
  bool get serversFailed => _serversFailed;

  String? get url => _url;

  int get reloads => _reloads;

  Future<void> start() async {
    if (_starting || _disposed) return;
    _starting = true;
    try {
      await _start();
    } finally {
      _starting = false;
    }
  }

  Future<void> _start() async {
    _phase = PreviewPhase.opening;
    _closed = false;
    _changed();
    final pages = _preview.pages;
    PreviewHandle? handle;
    try {
      if (!await pages.supported()) return _settle(PreviewPhase.unsupported);
      handle = await _preview.open();
      if (_disposed) return handle.close();
      _handle = handle;
      final status = handle.status();
      final proxy = status == PreviewStatus.open ? handle.proxy() : null;
      if (proxy == null) {
        handle.close();
        return _settle(
          status == PreviewStatus.off ? PreviewPhase.off : PreviewPhase.ended,
        );
      }
      _proxy = proxy;
      _claimed = true;
      await pages.route(proxy);
      if (_disposed) return;
      _phase = PreviewPhase.open;
      unawaited(handle.ended().then((_) => _end()));
      _changed();
      await refreshServers();
    } on Object catch (error) {
      debugPrint('Preview: open failed: $error');
      handle?.close();
      if (_disposed) return;
      _settle(
        error is CoreFailure && error.code == 'capability_unavailable'
            ? PreviewPhase.unavailable
            : PreviewPhase.failed,
      );
    }
  }

  void _settle(PreviewPhase phase) {
    if (_disposed) return;
    _phase = phase;
    _changed();
  }

  Future<void> refreshServers() async {
    if (_disposed || _loadingServers) return;
    _loadingServers = true;
    _changed();
    try {
      final scripts = await _preview.servers(projectId, worktreeId);
      if (_disposed) return;
      _servers = previewServers(scripts);
      _serversFailed = false;
      _url ??= _servers.firstOrNull?.url;
    } on Object catch (error) {
      debugPrint('Preview: reading dev servers failed: $error');
      _serversFailed = true;
    } finally {
      _loadingServers = false;
      _changed();
    }
  }

  void select(String url) {
    if (_url == url) return reload();
    _url = url;
    _changed();
  }

  bool enter(String text) {
    final url = typedPreviewUrl(text);
    if (url == null) return false;
    select(url);
    return true;
  }

  void reload() {
    _reloads++;
    _changed();
  }

  void _end() {
    if (_disposed || _closed) return;
    _close();
    _settle(PreviewPhase.ended);
  }

  void _close() {
    if (_closed) return;
    _closed = true;
    _handle?.close();
    final proxy = _proxy;
    if (_claimed && proxy != null) {
      unawaited(_quietly(_preview.pages.wipe(proxy)));
    }
  }

  Future<void> _quietly(Future<void> step) => step.catchError((Object error) {
    debugPrint('Preview: page view storage failed: $error');
  });

  void _changed() {
    if (!_disposed) notifyListeners();
  }

  @override
  void dispose() {
    _disposed = true;
    _close();
    final proxy = _proxy;
    if (_claimed && proxy != null) {
      unawaited(_quietly(_preview.pages.release(proxy)));
    }
    super.dispose();
  }
}
