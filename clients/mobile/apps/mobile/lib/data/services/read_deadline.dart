import 'dart:async';

Future<T> withReadDeadline<T>(
  Duration within,
  Future<T> Function(Future<void> expired) read,
) async {
  final expired = Completer<void>();
  final deadline = Timer(within, expired.complete);
  try {
    return await read(expired.future).timeout(within);
  } finally {
    deadline.cancel();
  }
}
