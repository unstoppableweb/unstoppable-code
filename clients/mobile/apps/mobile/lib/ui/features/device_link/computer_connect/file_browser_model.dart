import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:mobile/device_link/worktree_ref.dart';
import 'package:mobile/ui/core/file_viewer/file_viewer_source.dart';
import 'files_model.dart';

/// One row of a browsed folder: a root to enter, or an entry under one.
sealed class FileBrowserRow {
  const FileBrowserRow();
}

final class FileBrowserRootRow extends FileBrowserRow {
  const FileBrowserRootRow(this.root);
  final ComputerFileRoot root;
}

final class FileBrowserEntryRow extends FileBrowserRow {
  const FileBrowserEntryRow(this.root, this.entry);
  final ComputerFileRoot root;
  final ComputerFolderEntry entry;
}

/// Reads one browser screen's rows. The top screen lists the worktree's
/// roots, or the only root's own entries when there is one (most
/// worktrees); a folder screen lists its folder's entries.
typedef FileBrowserRead = Future<List<FileBrowserRow>> Function();

FileBrowserRead readWorktreeTop(ComputerFiles files, DeviceWorktreeRef ref) =>
    () async {
      final roots = await files.roots(ref);
      if (roots.length == 1) return readFolder(files, roots.single, '')();
      return [for (final root in roots) FileBrowserRootRow(root)];
    };

FileBrowserRead readFolder(
  ComputerFiles files,
  ComputerFileRoot root,
  String relativeDir,
) =>
    () async => [
      for (final entry in await files.folder(root, relativeDir))
        FileBrowserEntryRow(root, entry),
    ];

/// One browser screen's rows. A failure stays visible while it is retried,
/// and is read again when the computer returns.
class FileBrowserListing extends ChangeNotifier {
  FileBrowserListing({required this.read, required this._online});

  final FileBrowserRead read;

  bool _online;
  bool _loading = false;
  List<FileBrowserRow>? _rows;
  FileViewerProblem? _problem;
  int _seq = 0;
  bool _disposed = false;

  bool get loading => _loading;

  /// Null until the first read succeeds.
  List<FileBrowserRow>? get rows => _rows;
  FileViewerProblem? get problem => _problem;

  void setOnline(bool online) {
    final returned = online && !_online;
    _online = online;
    // Anything that went wrong before the reconnect is worth reading again.
    if (returned && _problem != null) unawaited(load());
  }

  Future<void> load() async {
    if (_disposed) return;
    final seq = ++_seq;
    if (!_online) {
      _settle(problem: FileViewerProblem.offline);
      return;
    }
    _loading = true;
    notifyListeners();
    List<FileBrowserRow>? rows;
    FileViewerProblem? problem;
    try {
      rows = await read();
    } on FileViewerException catch (error) {
      problem = error.problem;
    } catch (_) {
      problem = FileViewerProblem.unavailable;
    }
    if (_disposed || seq != _seq) return;
    _settle(rows: rows, problem: problem);
  }

  void _settle({List<FileBrowserRow>? rows, FileViewerProblem? problem}) {
    _loading = false;
    _rows = rows;
    _problem = problem;
    notifyListeners();
  }

  @override
  void dispose() {
    _disposed = true;
    super.dispose();
  }
}
