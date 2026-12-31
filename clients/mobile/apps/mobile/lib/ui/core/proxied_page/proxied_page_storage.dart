import 'package:computer_connect_core/computer_connect_core.dart';
import 'package:flutter/foundation.dart';

abstract interface class ProxiedPageStorage {
  Future<bool> supported();

  Future<void> route(LiveShareProxyView proxy);

  Future<void> wipe(LiveShareProxyView proxy);

  Future<void> release(LiveShareProxyView proxy);

  Future<void> clear();

  Future<void> clearLeftOpen();
}

abstract interface class ProxiedPageRouteMarker {
  Future<bool> isSet();
  Future<void> set(bool value);
}

abstract interface class ProxiedPageWebData {
  Future<bool> supported();
  Future<void> setRoute(LiveShareProxyView proxy);
  Future<void> removeRoute();
  Future<void> clearData();
}

final class SharedProxiedPageStorage implements ProxiedPageStorage {
  SharedProxiedPageStorage(this._data, this._routed);

  final ProxiedPageWebData _data;
  final ProxiedPageRouteMarker _routed;
  Future<void> _queue = Future.value();
  String? _owner;

  @override
  Future<bool> supported() => _data.supported();

  @override
  Future<void> route(LiveShareProxyView proxy) => _run(() async {
    _owner = null;
    await _routed.set(true);
    try {
      await _data.clearData();
      await _data.setRoute(proxy);
    } on Object {
      await _unrouteAndClear();
      rethrow;
    }
    _owner = proxy.realm;
  });

  @override
  Future<void> wipe(LiveShareProxyView proxy) => _run(() async {
    if (_owner == proxy.realm) await _data.clearData();
  });

  @override
  Future<void> release(LiveShareProxyView proxy) => _run(() async {
    if (_owner != proxy.realm) return;
    await _unrouteAndClear();
  });

  @override
  Future<void> clear() => _run(() async {
    if (_owner != null) {
      await _data.clearData();
    } else {
      await _unrouteAndClear();
    }
  });

  @override
  Future<void> clearLeftOpen() => _run(() async {
    if (_owner == null && await _routed.isSet()) await _unrouteAndClear();
  });

  Future<void> _unrouteAndClear() async {
    _owner = null;
    try {
      await _data.removeRoute();
    } finally {
      await _data.clearData();
    }
    await _routed.set(false);
  }

  Future<void> _run(Future<void> Function() step) {
    final next = _queue.then((_) => step());
    _queue = next.catchError((Object error) {
      debugPrint('Proxied page view storage failed: $error');
    });
    return next;
  }
}
