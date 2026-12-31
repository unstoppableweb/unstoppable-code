import 'dart:async';

import 'package:computer_connect_core/computer_connect_core.dart';
import 'package:flutter/foundation.dart';

sealed class WebPageRoute {
  const WebPageRoute();
}

final class OpenWebPageRoute extends WebPageRoute {
  const OpenWebPageRoute();
}

final class HostsWebPageRoute extends WebPageRoute {
  const HostsWebPageRoute(this.hosts);

  final Set<String> hosts;

  @override
  bool operator ==(Object other) =>
      other is HostsWebPageRoute && setEquals(other.hosts, hosts);

  @override
  int get hashCode => Object.hashAllUnordered(hosts);
}

final class ProxiedWebPageRoute extends WebPageRoute {
  const ProxiedWebPageRoute(this.proxy);

  final LiveShareProxyView proxy;
}

final class WebPageRouteException implements Exception {
  const WebPageRouteException(this.cause);

  final Object cause;

  @override
  String toString() => 'WebPageRouteException($cause)';
}

final class WebPageHold {
  WebPageHold._(this._routes, this._route, this._onWanted);

  final WebPageRoutes _routes;
  final WebPageRoute _route;
  VoidCallback? _onWanted;
  final _granted = Completer<bool>();
  Timer? _limit;

  Future<bool> get granted => _granted.future;

  void release() => _routes._release(this);

  void _settle(bool granted) {
    _limit?.cancel();
    if (!_granted.isCompleted) _granted.complete(granted);
  }

  void _fail(Object cause, StackTrace stack) {
    _limit?.cancel();
    if (!_granted.isCompleted) {
      _granted.completeError(WebPageRouteException(cause), stack);
    }
  }
}

final class WebPageRoutes {
  WebPageRoutes(this._apply);

  static const limit = Duration(seconds: 10);

  final Future<void> Function(WebPageRoute route) _apply;
  final _holding = <WebPageHold>{};
  final _wanted = <WebPageHold>[];
  final _yielded = <WebPageHold>[];
  final _closing = <Future<void>>{};
  WebPageRoute? _route;
  bool _applying = false;

  WebPageHold hold(
    WebPageRoute route, {
    VoidCallback? onWanted,
    bool afterOthers = false,
  }) {
    final hold = WebPageHold._(this, route, onWanted);
    if (afterOthers) {
      _yielded.insert(0, hold);
    } else {
      _wanted.insert(0, hold);
      hold._limit = Timer(limit, () {
        _wanted.remove(hold);
        hold._fail(TimeoutException('A page kept its route', limit), .current);
        unawaited(_advance());
      });
    }
    unawaited(_advance());
    return hold;
  }

  Future<void> closing(Future<void> page) async {
    _closing.add(page);
    try {
      await page;
    } finally {
      _closing.remove(page);
      unawaited(_advance());
    }
  }

  Future<void> clear() async {
    await Future.wait(_closing);
    if (_holding.isNotEmpty || _wanted.isNotEmpty || _yielded.isNotEmpty) {
      return;
    }
    final open = hold(const OpenWebPageRoute());
    try {
      await open.granted;
    } finally {
      open.release();
    }
  }

  void _release(WebPageHold hold) {
    _holding.remove(hold);
    _wanted.remove(hold);
    _yielded.remove(hold);
    hold._settle(false);
    unawaited(_advance());
  }

  Future<void> _advance() async {
    await null;
    if (_applying) return;
    while (_wanted.isNotEmpty || _yielded.isNotEmpty) {
      final next = (_wanted.firstOrNull ?? _yielded.first)._route;
      if (next != _route) {
        if (_holding.isNotEmpty) return _askToYield();
        if (_closing.isNotEmpty) return;
        _applying = true;
        _route = null;
        try {
          await _apply(next);
          _route = next;
        } on Object catch (error, stack) {
          for (final hold in _take(next)) {
            hold._fail(error, stack);
          }
          continue;
        } finally {
          _applying = false;
        }
      }
      for (final hold in _take(next)) {
        _holding.add(hold);
        hold._settle(true);
      }
    }
  }

  List<WebPageHold> _take(WebPageRoute route) {
    final taken = [
      for (final hold in [..._wanted, ..._yielded])
        if (hold._route == route) hold,
    ];
    _wanted.removeWhere(taken.contains);
    _yielded.removeWhere(taken.contains);
    return taken;
  }

  void _askToYield() {
    if (_wanted.isEmpty) return;
    for (final hold in _holding.toList()) {
      final ask = hold._onWanted;
      hold._onWanted = null;
      ask?.call();
    }
  }
}
