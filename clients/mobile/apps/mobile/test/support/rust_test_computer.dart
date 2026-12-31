import 'dart:async';
import 'package:mobile/ui/core/proxied_page/proxied_page_storage.dart';
import 'dart:convert';
import 'dart:io';

import 'package:computer_connect_core/computer_connect_core.dart';
import 'package:mobile/device_link/desktop/ipc.dart';
import 'package:mobile/device_link/rust_core/account_link.dart';
import 'package:mobile/device_link/rust_core/value_codec.dart';
import 'package:mobile/ui/features/device_link/computer_connect/rust/rust_account.dart';

import 'fake_desktop_computer.dart';

const _account = 'test-account';
const _session = 'test-session';

final class RustTestComputer {
  RustTestComputer._(this.computer, this._directory, this.protocolVersion);

  final FakeDesktopComputer computer;

  final int protocolVersion;
  final Directory _directory;
  late final ComputerConnectCore core;
  late final RustComputerAccount account;

  final _releases = <Future<void> Function()>[];

  bool reachable = true;
  bool appOwnsAccount = false;

  int get inFlight => _inFlight;
  int _inFlight = 0;

  static Future<RustTestComputer> connect(
    FakeDesktopComputer computer, {
    int protocolVersion = 7,
  }) async {
    final directory = await Directory.systemTemp.createTemp('rust-computer-');
    final test = RustTestComputer._(computer, directory, protocolVersion);
    test._releases.add(() => directory.delete(recursive: true));
    try {
      await test._connect();
    } catch (_) {
      await test.dispose();
      rethrow;
    }
    return test;
  }

  Future<void> _connect() async {
    core = await ComputerConnectCore.openWithTestDesktop(
      origin: 'http://127.0.0.1:1',
      databasePath: '${_directory.path}/core.sqlite',
      wrappingKey: base64Url.encode(List.filled(32, 3)).replaceAll('=', ''),
      deviceName: 'Test phone',
      platform: 'darwin',
      requests: _request,
    );
    _releases.add(core.close);
    final pushes = computer.events.listen(_deliver);
    _releases.add(pushes.cancel);
    final opened = core;
    account = RustComputerAccount(
      open: () async => opened.account,
      link: RustDesktopAccountLink(
        () async => opened,
        sessionToken: () => _session,
        twoFactorProof: () => null,
        accountId: () => _account,
      ),
      accountId: _account,
      pages: SharedProxiedPageStorage(const _NoPageView(), _NoRouteMarker()),
    );
    _releases.add(() async {
      if (!appOwnsAccount) account.dispose();
    });
    await account.restore();
    await account.findComputers();
    final discoveryDeadline = DateTime.now().add(const Duration(seconds: 5));
    while (account.busy ||
        !account.setupRows.any(
          (row) => row.computerId == core.testDesktop.computerId() && !row.busy,
        )) {
      if (DateTime.now().isAfter(discoveryDeadline)) {
        throw StateError('The test computer was not discovered.');
      }
      await Future<void>.delayed(const Duration(milliseconds: 10));
    }
    await account.connect(core.testDesktop.computerId());
    final deadline = DateTime.now().add(const Duration(seconds: 5));
    while (account.sessions.selected?.chats.online != true) {
      if (DateTime.now().isAfter(deadline)) {
        throw StateError('The test computer did not connect.');
      }
      await Future<void>.delayed(const Duration(milliseconds: 10));
    }
  }

  String get computerId => core.testDesktop.computerId();

  void _request(String json) {
    final request = jsonDecode(json) as Map<String, dynamic>;
    final id = request['id'];
    final params = decodeRustValue(request['params']);
    _inFlight++;
    _answer(request['method'], params).then(
      (value) => _respond({'id': id, 'ok': true, 'value': value}),
      onError: (Object error) => _respond({
        'id': id,
        'ok': false,
        'error': {
          'message': '$error',
          'code': error is DesktopIpcRefusal ? error.code : 'unanswered',
        },
      }),
    );
  }

  Future<Object?> _answer(Object? method, Object? params) async =>
      switch ((method, params)) {
        ('session.hello', _) when !reachable => throw DesktopIpcRefusal(
          'The computer is not reachable.',
        ),
        ('session.hello', _) => {
          'version': {'protocolVersion': protocolVersion, 'appVersion': 'test'},
          'name': 'Test computer',
          'features': computer.features,
        },
        (
          'ipc.invoke',
          {'channel': final String channel, 'args': final List<Object?> args},
        ) =>
          await computer.invoke(channel, args),
        _ => throw DesktopIpcRefusal('Unknown method $method'),
      };

  void _respond(Map<String, dynamic> response) {
    _inFlight--;
    _deliver({'kind': 'response', ...response});
  }

  void _deliver(Map<String, dynamic> message) {
    try {
      core.testDesktop.deliver(
        messageJson: jsonEncode(encodeRustValue(message)),
      );
    } on CoreFailure catch (failure) {
      if (failure.code != 'not_connected') rethrow;
    }
  }

  void goOffline() {
    reachable = false;
    core.testDesktop.deliver(
      messageJson: jsonEncode({
        'kind': 'event',
        'name': 'session.ended',
        'payload': <String, Object?>{},
      }),
    );
  }

  Future<void> dispose() async {
    while (_releases.isNotEmpty) {
      await _releases.removeLast()();
    }
  }
}

final class _NoPageView implements ProxiedPageWebData {
  const _NoPageView();

  @override
  Future<bool> supported() async => false;
  @override
  Future<void> setRoute(LiveShareProxyView proxy) async {}
  @override
  Future<void> removeRoute() async {}
  @override
  Future<void> clearData() async {}
}

final class _NoRouteMarker implements ProxiedPageRouteMarker {
  bool _value = false;

  @override
  Future<bool> isSet() async => _value;
  @override
  Future<void> set(bool value) async => _value = value;
}
