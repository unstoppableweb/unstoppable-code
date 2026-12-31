import 'dart:io';

import 'package:flutter/services.dart';
import 'package:mobile/services/downloads_platform.dart';

enum OpenedArtifactFile { opened, noApp, failed }

final class ArtifactFileException implements Exception {
  const ArtifactFileException(this.step, this.code);

  final String step;
  final Object? code;

  @override
  String toString() => 'ArtifactFileException($step, $code)';
}

class ArtifactFiles {
  ArtifactFiles({
    required this.platform,
    required this.temporaryDirectory,
    required this.report,
  });

  static const _folder = 'artifact-files';

  final DownloadsPlatform platform;
  final Future<Directory> Function() temporaryDirectory;
  final void Function(Object error, StackTrace stack) report;
  Object? _owner;
  String? _shown;
  int _clears = 0;
  bool _launched = false;
  Future<void>? _clearing;
  Future<File?>? _writing;

  bool get isOpen => _shown != null;

  Future<OpenedArtifactFile> open({
    required Object owner,
    required String name,
    required String mimeType,
    required Uint8List bytes,
  }) async {
    final cleared = clear();
    final clears = _clears;
    bool current() => clears == _clears;
    _owner = owner;
    await cleared;
    final root = await _root();
    if (root == null || !current()) return OpenedArtifactFile.failed;
    final writing = _writing = _write(root, name, bytes, current);
    final file = await writing;
    var result = OpenedArtifactFile.failed;
    if (!current()) return result;
    if (file != null) {
      _shown = file.path;
      try {
        result = await platform.openFile(path: file.path, mimeType: mimeType)
            ? OpenedArtifactFile.opened
            : OpenedArtifactFile.noApp;
      } on PlatformException catch (error, stack) {
        _report('open', error.code, stack);
      }
    }
    if (current() && result != OpenedArtifactFile.opened) await clear();
    return result;
  }

  Future<File?> _write(
    Directory root,
    String name,
    Uint8List bytes,
    bool Function() current,
  ) async {
    try {
      await root.create(recursive: true);
      final own = await root.createTemp();
      if (!current()) return null;
      final file = File('${own.path}/$name');
      return await file.writeAsBytes(bytes, flush: true);
    } on FileSystemException catch (error, stack) {
      _report('write', error.osError?.errorCode, stack);
      return null;
    }
  }

  Future<void> close(Object owner) async {
    if (_owner == owner) await clear();
  }

  Future<void> clear() {
    _owner = null;
    _clears++;
    return _clearing ??= _clear().whenComplete(() => _clearing = null);
  }

  Future<void> _clear() async {
    final shown = _shown;
    _shown = null;
    if (shown != null) await _close(shown);
    await _writing;
    if (await _root() case final root?) await _delete(root);
  }

  Future<void> _close(String path) async {
    try {
      await platform.closeFile(path: path);
    } on PlatformException catch (error, stack) {
      _report('close', error.code, stack);
    }
  }

  Future<void> _delete(Directory folder) async {
    final launched = _launched;
    _launched = true;
    try {
      if (!await folder.exists()) return;
      if (!launched) {
        await for (final left in folder.list(recursive: true)) {
          if (left is File) await _close(left.path);
        }
      }
      await folder.delete(recursive: true);
    } on FileSystemException catch (error, stack) {
      _report('delete', error.osError?.errorCode, stack);
    }
  }

  void _report(String step, Object? code, StackTrace stack) =>
      report(ArtifactFileException(step, code), stack);

  Future<Directory?> _root() async {
    try {
      return Directory('${(await temporaryDirectory()).path}/$_folder');
    } on Exception catch (error, stack) {
      _report('find', error.runtimeType, stack);
      return null;
    }
  }
}
