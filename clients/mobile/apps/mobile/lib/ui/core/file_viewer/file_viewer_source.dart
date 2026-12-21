import 'dart:typed_data';

/// Why a file, or a file it links to, cannot be shown. Each maps to one safe
/// message, so transport errors never reach the screen.
enum FileViewerProblem {
  invalidPath,
  notFound,
  unsupported,
  permissionDenied,
  offline,
  timedOut,
  unavailable,
  sessionEnded,

  /// The computer's app is too old to serve this read.
  outdatedHost,

  /// The file is bigger than the computer sends for a download.
  tooLarge,

  /// The file changed on the computer while it was downloading.
  changed,

  /// The file holds secrets an agent was given, so the computer withholds it.
  hidden,

  /// The download arrived but the phone couldn't save it.
  notSaved,
}

final class FileViewerException implements Exception {
  const FileViewerException(this.problem);

  final FileViewerProblem problem;

  @override
  String toString() => 'FileViewerException(${problem.name})';
}

final class FileViewerText {
  const FileViewerText({required this.contents, required this.truncated});

  final String contents;
  final bool truncated;
}

/// One piece of a download: the bytes from the asked-for offset, the whole
/// file's size, and the version that pins the file for the next piece.
final class FileViewerChunk {
  const FileViewerChunk({
    required this.bytes,
    required this.sizeBytes,
    required this.version,
  });

  final Uint8List bytes;
  final int sizeBytes;
  final String version;
}

/// Reads files under one root on a connected computer. Paths are already
/// normalized and root-relative (see `normalizeFileViewerPath`); the computer
/// still owns containment. Failures throw [FileViewerException].
abstract interface class FileViewerSource {
  /// The file as text. A file that cannot be shown as text throws
  /// [FileViewerProblem.unsupported].
  Future<FileViewerText> readText(String path);

  /// The file's raw bytes, for images and the assets a page links to.
  Future<Uint8List> readBytes(String path);

  /// Up to [length] bytes of any file from [offset], to download it.
  /// [version] is the first chunk's; a file that changed since then throws
  /// [FileViewerProblem.changed], and one too big to send throws
  /// [FileViewerProblem.tooLarge].
  Future<FileViewerChunk> readChunk(
    String path, {
    required int offset,
    required int length,
    String? version,
  });
}
