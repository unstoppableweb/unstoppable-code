import 'dart:async';

import 'package:computer_connect_core/computer_connect_core.dart';
import 'package:mobile/device_link/rust_core/failures.dart';

final class ViewRevisions {
  ViewRevisions({this.current = 0});

  int current;
  final _waiting = <(int, Completer<void>)>[];
  Object? _failure;

  void reached(int revision) {
    current = revision;
    _waiting.removeWhere((w) {
      if (w.$1 > revision) return false;
      w.$2.complete();
      return true;
    });
  }

  Future<void> wait(int revision) {
    if (_failure case final failure?) return Future.error(failure);
    if (revision <= current) return Future.value();
    final done = Completer<void>();
    _waiting.add((revision, done));
    return done.future;
  }

  void ended([Object? error]) => fail(switch (error) {
    null => rustFailure(viewsEnded),
    final CoreFailure failure => rustFailure(failure),
    final other => other,
  });

  void fail(Object failure) {
    final first = _failure ??= failure;
    for (final (_, done) in _waiting) {
      done.completeError(first);
    }
    _waiting.clear();
  }
}
