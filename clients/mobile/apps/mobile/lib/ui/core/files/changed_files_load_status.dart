library;

const kChangedFilesLoadFailed = "Couldn't load changed files. Try again.";

const kChangedFilesTimedOut = 'Changed files took too long to load. Try again.';

const kChangedFilesOffline =
    'Not connected to your desktop. Go back and reconnect to load changed '
    'files.';

enum ChangedFilesLoadPhase { idle, loading, loaded, failed }

final class ChangedFilesLoadStatus {
  const ChangedFilesLoadStatus._(this.phase) : error = null, canRetry = false;
  const ChangedFilesLoadStatus.failed(String this.error)
    : phase = ChangedFilesLoadPhase.failed,
      canRetry = true;
  const ChangedFilesLoadStatus._offline()
    : phase = ChangedFilesLoadPhase.failed,
      error = kChangedFilesOffline,
      canRetry = false;

  static const idle = ChangedFilesLoadStatus._(ChangedFilesLoadPhase.idle);
  static const loading = ChangedFilesLoadStatus._(
    ChangedFilesLoadPhase.loading,
  );
  static const loaded = ChangedFilesLoadStatus._(ChangedFilesLoadPhase.loaded);

  static const offline = ChangedFilesLoadStatus._offline();

  final ChangedFilesLoadPhase phase;

  final String? error;

  final bool canRetry;

  @override
  bool operator ==(Object other) =>
      other is ChangedFilesLoadStatus &&
      other.phase == phase &&
      other.error == error &&
      other.canRetry == canRetry;

  @override
  int get hashCode => Object.hash(phase, error, canRetry);

  @override
  String toString() => 'ChangedFilesLoadStatus($phase, $error, $canRetry)';
}
