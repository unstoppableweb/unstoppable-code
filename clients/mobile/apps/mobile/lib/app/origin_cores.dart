import 'package:mobile/device_link/rust_core/failures.dart';

final class OriginCores<C> {
  OriginCores({required this._open, required this._close});

  final Future<C> Function(String origin, bool Function() isCurrent) _open;
  final Future<void> Function(C core) _close;
  final _cores = <String, Future<C>>{};
  Future<void> _forgetting = Future<void>.value();
  int _generation = 0;
  bool _closed = false;

  Future<C> core(String origin) => _closed
      ? Future.error(coreShutdown)
      : _cores[origin] ??= _start(origin, _generation);

  Future<C> _start(String origin, int generation) async {
    bool isCurrent() => !_closed && generation == _generation;
    try {
      await _forgetting;
      if (!isCurrent()) throw coreShutdown;
      return await _open(origin, isCurrent);
    } catch (_) {
      if (generation == _generation) _cores.remove(origin);
      rethrow;
    }
  }

  Future<void> forget() {
    _generation++;
    final forgotten = Future.wait([_forgetting, _closeAll()]);
    _forgetting = forgotten.then((_) {}, onError: (Object _) {});
    return forgotten;
  }

  Future<void> close() {
    _closed = true;
    return _closeAll();
  }

  Future<void> _closeAll() {
    final cores = [..._cores.values];
    _cores.clear();
    return Future.wait([
      for (final core in cores) core.then(_close, onError: (Object _) {}),
    ]);
  }
}
