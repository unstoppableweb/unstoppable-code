import 'dart:async';
import 'dart:collection';

import 'package:flutter/foundation.dart';
import 'package:mobile/device_link/worktree_ref.dart';
import 'package:mobile/ui/core/file_viewer/file_viewer_source.dart';
import 'package:mobile/ui/core/widgets/transcript_file_links.dart';
import 'files_model.dart';

/// Asks the computer whether the paths a computer chat's transcript shows as
/// inline code name files in its worktree, so only real files become links.
///
/// Answers are kept per worktree: a found file for the session, a missing
/// one for [missingFor] (an agent may create it later), and a failed check
/// for [failedFor]. A computer too old to resolve links is not asked again
/// until the phone reconnects. At most [maxInFlight] checks run at once and
/// [maxWaiting] wait; more answer false at once.
///
/// Listeners hear when unanswered paths are worth asking about again: when
/// the computer comes back online, and when an overflowed queue drains after
/// the computer answered at least one of its checks.
///
/// A found file stays linked for the session. If the agent deletes it later,
/// tapping the link says the file wasn't found.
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

  /// The selected chat's worktree, read when a path is checked.
  final DeviceWorktreeRef? Function() ref;

  /// Notifies when [online] may have changed.
  final Listenable connection;
  final bool Function() online;
  final DateTime Function() _now;
  final Duration missingFor;
  final Duration failedFor;
  final int maxInFlight;
  final int maxWaiting;
  final int maxKept;

  /// Insertion-ordered, oldest first. A found file maps to null; a missing
  /// or failed one to when its answer expires.
  final _kept = <String, DateTime?>{};
  final _pending = <String, Future<bool>>{};
  final _waiting = Queue<void Function()>();
  int _inFlight = 0;
  bool _wasOnline = false;

  /// The computer refused the resolve channel (an older desktop app).
  bool _outdatedHost = false;

  /// A check answered false because the queue was full.
  bool _overflowed = false;

  /// A check since the overflow got a real answer (found or missing), so
  /// the computer is answering and the turned-away paths are worth asking.
  bool _answeredSinceOverflow = false;

  /// Bumped by every reconnect; an answer from an earlier connection is
  /// neither kept nor shared.
  int _connection = 0;
  bool _disposed = false;

  void _onConnection() {
    final nowOnline = online();
    final returned = nowOnline && !_wasOnline;
    _wasOnline = nowOnline;
    if (!returned) return;
    // The computer may have been updated, and nothing that failed while it
    // was away is worth keeping, nor any check still waiting on the old
    // connection.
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
      // A finishing check hands its slot straight to this one.
      final turn = Completer<void>();
      _waiting.add(turn.complete);
      await turn.future;
    } else {
      _inFlight++;
    }
    // Only an answer from the current connection is kept.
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
        // Asking the turned-away paths again only helps while the computer
        // answers; a computer that only fails would refill the queue.
        if (_inFlight == 0 && _overflowed && _answeredSinceOverflow) {
          _overflowed = false;
          _answeredSinceOverflow = false;
          // Paths turned away while the queue was full can be asked now.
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
