import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:computer_connect_core/computer_connect_core.dart';
import 'package:crypto/crypto.dart';
import 'package:flutter/foundation.dart';
import 'package:mobile/data/models/computer_recent_order.dart';
import 'package:mobile/device_link/rust_core/account_link.dart';
import 'package:mobile/app/rust_live_share.dart';
import 'package:mobile/device_link/rust_core/failures.dart';
import 'package:mobile/device_link/store.dart';
import 'package:mobile/services/analytics/product_analytics.dart';
import 'package:mobile/services/analytics/relay_connection_reporter.dart';
import 'package:mobile/services/app_build_info.dart';
import 'package:mobile/ui/core/proxied_page/proxied_page_storage.dart';
import 'package:mobile/ui/features/device_link/computer_connect/rust/rust_account.dart';
import 'package:mobile/ui/features/device_link/computer_connect/rust/rust_usage.dart';
import 'package:path_provider/path_provider.dart';

import 'computer_connect_transport.dart';
import 'device_link_device_name.dart';
import 'device_link_secure_store.dart';
import 'origin_cores.dart';
import 'rust_core_store.dart';

final class RustComputerConnectTransport implements ComputerConnectTransport {
  RustComputerConnectTransport({
    required this._analytics,
    required this._isForeground,
    required this._networkChanges,
    required this._pages,
  }) {
    unawaited(_quietly(_pages.clearLeftOpen()));
  }

  final ProxiedPageStorage _pages;

  static Future<void> _quietly(Future<void> step) =>
      step.catchError((Object error) {
        debugPrint('Computer Connect (Rust): page view storage failed: $error');
      });

  final ProductAnalytics _analytics;
  final bool Function() _isForeground;
  final Stream<void> _networkChanges;
  late final _cores = OriginCores<ComputerConnectCore>(
    open: _open,
    close: (core) => core.close(),
  );
  final _watching = <StreamSubscription<Object?>>[];
  Future<({Directory root, String key})>? _store;
  final _links = <String, RustDesktopAccountLink>{};

  final _adopted = <String, String>{};

  @override
  Future<void> signOut(String? token) async {
    try {
      await _endSessions(token);
    } finally {
      await _quietly(_pages.clear());
    }
  }

  Future<void> _endSessions(String? token) async {
    final ending = [
      for (final MapEntry(key: origin, value: link) in _links.entries)
        if (token == null || link.client.sessionToken() == token)
          (origin: origin, link: link, adopted: _adopted[origin]),
    ];
    for (final entry in ending) {
      _links.remove(entry.origin);
    }
    for (final (:origin, :link, :adopted) in ending) {
      await link.client.endSession(adopted ?? token);
      if (!_links.containsKey(origin)) _adopted.remove(origin);
    }
  }

  @override
  Future<void> close() {
    _stopWatching();
    return _cores.close();
  }

  @override
  Future<void> forgetStore() {
    _store = null;
    _stopWatching();
    return _cores.forget();
  }

  void _stopWatching() {
    _adopted.clear();
    for (final subscription in _watching) {
      unawaited(subscription.cancel());
    }
    _watching.clear();
  }

  @override
  ComputerConnectBinding bind({
    required String origin,
    required String accountId,
    required String? Function() sessionToken,
    required String? Function() twoFactorProof,
  }) {
    Future<ComputerConnectCore> core() => _cores.core(origin);
    final link = RustDesktopAccountLink(
      core,
      sessionToken: sessionToken,
      twoFactorProof: twoFactorProof,
      accountId: () => accountId,
      onAdopted: (token) => _adopted[origin] = token,
    );
    _links[origin] = link;
    return (
      createAccount: () => RustComputerAccount(
        open: () async => (await core()).account,
        link: link,
        accountId: accountId,
        pages: _pages,
        prepare: (current) async => importDartSavedComputersOnce(
          await core(),
          dartStore: DeviceLinkSecureStore.connection(
            accountId: accountId,
            origin: origin,
          ),
          current: current,
        ),
      ),
      createUsage: (account) =>
          RustProviderUsageSource(open: core, account: account),
      orderRecents: rustRecentOrder,
      openLiveShare: (grantId, hostDeviceId) async {
        await link.client.adoptSession();
        final viewer = await link.client.run(
          (core) =>
              core.liveShare.open(grantId: grantId, hostDeviceId: hostDeviceId),
        );
        return RustLiveShareViewHandle(viewer);
      },
    );
  }

  Future<ComputerConnectCore> _open(
    String origin,
    bool Function() isCurrent,
  ) async {
    final store = await _readyStore();
    final scope = sha256
        .convert(utf8.encode(origin))
        .toString()
        .substring(0, 16);
    final directory = Directory('${store.root.path}/$scope');
    await directory.create(recursive: true);
    final clientVersion = await _clientVersion();
    if (!isCurrent()) throw coreShutdown;
    final core = await ComputerConnectCore.open(
      origin: origin,
      databasePath: '${directory.path}/core.sqlite',
      wrappingKey: store.key,
      deviceName: deviceLinkDeviceName,
      platform: Platform.isIOS || Platform.isMacOS ? 'darwin' : 'linux',
      clientVersion: clientVersion,
      userAgent: _dartUserAgent(),
    );
    try {
      await importDartIdentityOnce(
        core,
        dartStore: DeviceLinkSecureStore.desktop(),
        marker: File('${directory.path}/dart-identity-import.json'),
      );
      if (!isCurrent()) throw coreShutdown;
      _watch(core);
      return core;
    } catch (_) {
      await core.close();
      rethrow;
    }
  }

  void _watch(ComputerConnectCore core) {
    _watching
      ..add(
        RelayConnectionReporter(
          analytics: _analytics,
          isForeground: _isForeground,
        ).watch(core.events),
      )
      ..add(
        _networkChanges.listen(
          (_) => unawaited(
            core.account.networkChanged().then<void>(
              (_) {},
              onError: (Object error) => debugPrint(
                'Computer Connect (Rust): network change failed: $error',
              ),
            ),
          ),
        ),
      );
  }

  Future<({Directory root, String key})> _readyStore() async {
    final store = _store ??= _openStore();
    try {
      return await store;
    } catch (_) {
      if (identical(_store, store)) _store = null;
      rethrow;
    }
  }

  static Future<({Directory root, String key})> _openStore() async {
    const name = 'computer-connect-rust';
    final root = Directory('${(await noBackupDirectory()).path}/$name');
    final key = await openRustCoreStore(
      root: root,
      legacy: Directory(
        '${(await getApplicationSupportDirectory()).path}/$name',
      ),
      key: DeviceLinkSecureStore.rustWrappingKey(),
    );
    return (root: root, key: key);
  }

  static String? _dartUserAgent() {
    final client = HttpClient();
    try {
      return client.userAgent;
    } finally {
      client.close(force: true);
    }
  }

  static Future<String?> _clientVersion() async {
    try {
      return (await AppBuildInfo.load()).appVersion;
    } catch (_) {
      return null;
    }
  }
}

Future<void> importDartIdentityOnce(
  ComputerConnectCore core, {
  required DeviceLinkStore dartStore,
  required File marker,
}) async {
  if (await marker.exists()) {
    final contents = await marker.readAsString();
    try {
      final previous = jsonDecode(contents);
      if (previous is! Map || previous['outcome'] != 'none') return;
    } on FormatException {
      return;
    }
  }
  final record = await dartStore.read();
  if (record == null) return;

  Map<String, Object?> outcome;
  try {
    final result = await core.bridge.importIdentity(
      source: IdentityImport.dartRecord(record: record),
      force: false,
    );
    outcome = {
      'outcome': 'imported',
      'deviceId': result.deviceId,
      'pins': result.pins,
      'replaced': result.replaced,
    };
  } on CoreFailure catch (error) {
    if (!const {
      'identity_exists',
      'identity_unreadable',
      'invalid_identity',
      'pin_conflict',
    }.contains(error.code)) {
      rethrow;
    }
    outcome = {'outcome': 'not_imported', 'code': error.code};
  }
  final summary = jsonEncode({
    ...outcome,
    'at': DateTime.now().toUtc().toIso8601String(),
  });
  final pending = File('${marker.path}.tmp');
  await pending.writeAsString(summary, flush: true);
  await pending.rename(marker.path);
  debugPrint('Computer Connect (Rust): Dart identity import: $summary');
}

Future<void> importDartSavedComputersOnce(
  ComputerConnectCore core, {
  required DeviceLinkStore dartStore,
  required bool Function() current,
}) async {
  if (await core.bridge.savedComputers() != null) return;
  final record = await dartStore.read();
  if (record == null || !current()) return;
  try {
    await core.bridge.importSavedComputers(raw: record, force: false);
    debugPrint('Computer Connect (Rust): imported the Dart saved computers.');
  } on CoreFailure catch (error) {
    if (error.code == 'saved_exists') return;
    if (error.code != 'invalid_input') rethrow;
    debugPrint(
      'Computer Connect (Rust): saved computers not imported: ${error.code}',
    );
  }
}

List<int> rustRecentOrder({
  required List<List<ComputerRecentOrderKey>> computers,
  required int limit,
}) => OverviewService.recentOrder(
  computers: [
    for (final keys in computers)
      [
        for (final key in keys)
          RecentOrderKey(activityAtMs: key.activityAt, needsYou: key.needsYou),
      ],
  ],
  limit: limit,
);
