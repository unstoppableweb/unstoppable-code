import 'dart:async';
import 'dart:collection';

import 'package:flutter/foundation.dart';
import 'package:mobile/device_link/worktree_ref.dart';
import 'package:mobile/ui/core/file_viewer/file_viewer_source.dart';
import 'package:mobile/ui/core/widgets/transcript_file_links.dart';
import 'files_model.dart';

class DeviceTranscriptFileChecks extends ChangeNotifier
    implements TranscriptFileCheck {
  DeviceTranscriptFileChecks({
    required this.files,
    required this.ref,
    required this.connection,
    required this.online,
    DateTime Function()? now,
    this.missingFor = const Duration(seconds: 30),
    this.failedFor = const Duration(seconds: 5),
    this.maxInFlight = 2,
    this.maxWaiting = 64,
    this.maxKept = 1000,
  }) : _now = now ?? DateTime.now {
    _wasOnline = online();
    connection.addListener(_onConnection);
  }

  final ComputerFiles files;

  final DeviceWorktreeRef? Function() ref;

  final Listenable connection;
  final bool Function() online;
  final DateTime Function() _now;
  final Duration missingFor;
  final Duration failedFor;
  final int maxInFlight;
  final int maxWaiting;
  final int maxKept;

  final _kept = <String, DateTime?>{};
  final _pending = <String, Future<bool>>{};
  final _waiting = Queue<void Function()>();
  int _inFlight = 0;
  bool _wasOnline = false;

  bool _outdatedHost = false;

  bool _overflowed = false;

  bool _answeredSinceOverflow = false;

  int _connection = 0;
  bool _disposed = false;

  void _onConnection() {
    final nowOnline = online();
    final returned = nowOnline && !_wasOnline;
    _wasOnline = nowOnline;
    if (!returned) return;
    _connection++;
    _outdatedHost = false;
    _kept.removeWhere((_, expiresAt) => expiresAt != null);
    _pending.clear();
    notifyListeners();
  }

  String? _key(String path) {
    final worktree = ref();
    if (worktree == null) return null;
    return '${worktree.projectId}\u0000${worktree.worktreeId}\u0000$path';
  }

  @override
  bool? known(String path) {
    if (_outdatedHost) return false;
    final key = _key(path);
    if (key == null || !_kept.containsKey(key)) return null;
    final expiresAt = _kept[key];
    if (expiresAt == null) return true;
    if (_now().isBefore(expiresAt)) return false;
    _kept.remove(key);
    return null;
  }

  @override
  Future<bool> check(String path) {
    final worktree = ref();
    final key = _key(path);
    if (worktree == null || key == null || !online()) {
      return Future.value(false);
    }
    if (known(path) case final answer?) return Future.value(answer);
    if (_pending[key] case final pending?) return pending;
    if (_inFlight >= maxInFlight && _waiting.length >= maxWaiting) {
      if (!_overflowed) _answeredSinceOverflow = false;
      _overflowed = true;
      return Future.value(false);
    }
    final checking = _run(worktree, key, path, _connection);
    _pending[key] = checking;
    checking.whenComplete(() {
      if (identical(_pending[key], checking)) _pending.remove(key);
    }).ignore();
    return checking;
  }

  Future<bool> _run(
    DeviceWorktreeRef worktree,
    String key,
    String path,
    int connection,
  ) async {
    if (_inFlight >= maxInFlight) {
      final turn = Completer<void>();
      _waiting.add(turn.complete);
      await turn.future;
    } else {
      _inFlight++;
    }
    bool current() => connection == _connection;
    try {
      final found = await files.hasLinkedFile(worktree, path);
      if (current()) {
        _keep(key, found ? null : _now().add(missingFor));
        _answeredSinceOverflow = true;
      }
      return found;
    } on FileViewerException catch (error) {
      if (!current()) return false;
      if (error.problem == FileViewerProblem.outdatedHost) {
        _outdatedHost = true;
      } else {
        _keep(key, _now().add(failedFor));
      }
      return false;
    } catch (_) {
      if (current()) _keep(key, _now().add(failedFor));
      return false;
    } finally {
      if (_waiting.isNotEmpty) {
        _waiting.removeFirst()();
      } else {
        _inFlight--;
        if (_inFlight == 0 && _overflowed && _answeredSinceOverflow) {
          _overflowed = false;
          _answeredSinceOverflow = false;
          scheduleMicrotask(() {
            if (!_disposed) notifyListeners();
          });
        }
      }
    }
  }

  void _keep(String key, DateTime? expiresAt) {
    _kept.remove(key);
    _kept[key] = expiresAt;
    while (_kept.length > maxKept) {
      _kept.remove(_kept.keys.first);
    }
  }

  @override
  void dispose() {
    _disposed = true;
    connection.removeListener(_onConnection);
    super.dispose();
  }
}
