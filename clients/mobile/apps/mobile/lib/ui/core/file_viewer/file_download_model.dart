import 'dart:async';
import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:mime/mime.dart';
import 'package:mobile/services/downloads_platform.dart';
import 'package:mobile/ui/core/file_viewer/file_viewer_source.dart';

/// The most a download pulls in one read: 1 MiB, which the computer caps.
const fileDownloadChunkBytes = 1024 * 1024;

/// The largest file the phone downloads. The computer refuses bigger files
/// too; this stops a download whose size it reports past the cap.
const fileDownloadMaxBytes = 100 * 1024 * 1024;

enum FileDownloadPhase { idle, downloading, saved, failed }

/// Downloads one file from the computer to the phone's Downloads, then
/// opens it in the phone's app for its type. The pieces are written to a
/// temporary file as they arrive, so a large file is never held in memory.
/// Closing the viewer ([dispose]) stops the download and deletes the
/// partial file.
class FileDownloadModel extends ChangeNotifier {
  FileDownloadModel({
    required this.source,
    required this.path,
    required this.fileName,
    required this.platform,
    required this.temporaryDirectory,
    this.chunkBytes = fileDownloadChunkBytes,
  });

  final FileViewerSource source;

  /// The normalized root-relative path; null when the path was unsafe.
  final String? path;
  final String fileName;
  final DownloadsPlatform platform;
  final Future<Directory> Function() temporaryDirectory;
  final int chunkBytes;

  FileDownloadPhase _phase = FileDownloadPhase.idle;
  int _received = 0;
  int? _total;
  FileViewerProblem? _problem;
  bool _noApp = false;
  String? _saved;
  bool _disposed = false;

  FileDownloadPhase get phase => _phase;
  int get received => _received;

  /// The file's size, once the first piece reports it.
  int? get total => _total;

  /// Why the last download failed.
  FileViewerProblem? get problem => _problem;

  /// The file saved, but no app on the phone opens it.
  bool get noApp => _noApp;

  /// Whole percent downloaded, once the size is known.
  int? get percent {
    final total = _total;
    if (total == null) return null;
    if (total == 0) return 100;
    return (_received * 100 ~/ total).clamp(0, 100);
  }

  String get mimeType => lookupMimeType(fileName) ?? 'application/octet-stream';

  /// Downloads the file, or opens it again once it is saved.
  Future<void> start() async {
    if (_disposed || _phase == FileDownloadPhase.downloading) return;
    if (_saved case final saved?) return _open(saved);
    final path = this.path;
    if (path == null) return _fail(FileViewerProblem.invalidPath);
    _phase = FileDownloadPhase.downloading;
    _received = 0;
    _total = null;
    _problem = null;
    _noApp = false;
    notifyListeners();

    File? partial;
    IOSink? sink;
    try {
      final directory = await temporaryDirectory();
      partial = File(
        '${directory.path}/download-${DateTime.now().microsecondsSinceEpoch}',
      );
      sink = partial.openWrite();
      String? version;
      while (true) {
        final chunk = await source.readChunk(
          path,
          offset: _received,
          length: chunkBytes,
          version: version,
        );
        if (_disposed) break;
        version ??= chunk.version;
        if (chunk.sizeBytes > fileDownloadMaxBytes) {
          throw const FileViewerException(FileViewerProblem.tooLarge);
        }
        _total = chunk.sizeBytes;
        sink.add(chunk.bytes);
        _received += chunk.bytes.length;
        notifyListeners();
        if (_received >= chunk.sizeBytes) break;
        // A piece that moves nothing forward would loop forever.
        if (chunk.bytes.isEmpty) {
          throw const FileViewerException(FileViewerProblem.unavailable);
        }
      }
      await sink.close();
      sink = null;
      if (_disposed) return;
      final String saved;
      try {
        saved = await platform.save(
          path: partial.path,
          name: fileName,
          mimeType: mimeType,
        );
      } on PlatformException catch (error) {
        // Not a network problem: the phone is out of space, or its
        // Downloads refused the file.
        debugPrint('Saving a download failed: ${error.code} ${error.message}');
        throw const FileViewerException(FileViewerProblem.notSaved);
      }
      if (_disposed) return;
      _saved = saved;
      _phase = FileDownloadPhase.saved;
      notifyListeners();
      await _open(saved);
    } on FileViewerException catch (error) {
      _fail(error.problem);
    } catch (_) {
      _fail(FileViewerProblem.unavailable);
    } finally {
      // Best effort: Android copies the download into Downloads and iOS
      // moves it, so whatever is left here is temporary.
      try {
        await sink?.close();
        if (partial != null && await partial.exists()) await partial.delete();
      } on FileSystemException {
        // The OS clears its temporary folder.
      }
    }
  }

  Future<void> _open(String saved) async {
    final bool opened;
    try {
      opened = await platform.open(saved: saved, mimeType: mimeType);
    } catch (_) {
      return _fail(FileViewerProblem.unavailable, keepSaved: true);
    }
    if (_disposed) return;
    _noApp = !opened;
    _problem = null;
    notifyListeners();
  }

  void _fail(FileViewerProblem problem, {bool keepSaved = false}) {
    if (_disposed) return;
    _phase = keepSaved ? FileDownloadPhase.saved : FileDownloadPhase.failed;
    _problem = problem;
    notifyListeners();
  }

  @override
  void dispose() {
    _disposed = true;
    super.dispose();
  }
}
