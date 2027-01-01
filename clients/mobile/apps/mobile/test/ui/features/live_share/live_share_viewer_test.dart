import 'dart:async';

import 'package:computer_connect_core/computer_connect_core.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:mobile/app/proxied_page_web_data.dart';
import 'package:mobile/data/models/live_share.dart';
import 'package:mobile/ui/core/proxied_page/proxied_page_policy.dart';
import 'package:mobile/ui/core/proxied_page/proxied_page_storage.dart';
import 'package:mobile/ui/features/live_share/live_share_ports.dart';
import 'package:mobile/ui/core/theme.dart';
import 'package:mobile/ui/features/device_link/computer_connect/preview/preview_model.dart';
import 'package:mobile/ui/features/device_link/computer_connect/preview/preview_ports.dart';
import 'package:mobile/ui/features/device_link/computer_connect/preview/preview_screen.dart';
import 'package:mobile/ui/features/device_link/computer_connect/preview/preview_servers.dart';
import 'package:mobile/ui/features/live_share/live_share_viewer_model.dart';

import '../../../support/fake_artifact_page.dart';

LiveShareProxyView proxyFor(String realm, int port) => LiveShareProxyView(
  host: '127.0.0.1',
  port: port,
  username: 'preview',
  password: 'secret',
  realm: 'Live share $realm',
);

final class ScriptedView implements LiveShareViewHandle {
  ScriptedView(this._proxy);

  final LiveShareProxyView _proxy;
  final states$ = StreamController<LiveShareViewState>();
  final calls = <String>[];
  bool closed = false;

  @override
  Stream<LiveShareViewState> states() => states$.stream;
  @override
  void follow() => calls.add('follow');
  @override
  void show(String tabId) => calls.add('show $tabId');
  @override
  LiveShareProxyView proxy() => _proxy;
  @override
  Future<LiveShareFileView> readPage(String tabId) async =>
      const LiveShareFileView(name: 'a.html', content: '', truncated: false);
  @override
  void close() => closed = true;
}

final class ScriptedWebData implements ProxiedPageWebData {
  ScriptedWebData({this.isSupported = true, this.routeFails = false});

  final bool isSupported;
  bool routeFails;
  final log = <String>[];
  LiveShareProxyView? route;

  @override
  Future<bool> supported() async => isSupported;
  @override
  Future<void> setRoute(LiveShareProxyView proxy) async {
    route = proxy;
    log.add('route ${proxy.port}');
    if (routeFails) throw StateError('proxy override refused');
  }

  @override
  Future<void> removeRoute() async {
    route = null;
    log.add('unroute');
  }

  @override
  Future<void> clearData() async => log.add('clear data');
}

final class MemoryRouteMarker implements ProxiedPageRouteMarker {
  bool value = false;

  @override
  Future<bool> isSet() async => value;
  @override
  Future<void> set(bool value) async => this.value = value;
}

LiveShareViewState viewState(
  LiveShareStatus status, {
  List<LiveSharePageView> pages = const [],
  LiveSharePageView? shown,
}) => LiveShareViewState(
  status: status,
  title: 'Fixture',
  entryName: null,
  viewing: 1,
  greeted: true,
  follows: true,
  following: true,
  pages: pages,
  shown: shown,
  revision: 1,
);

const webPage = LiveSharePageView(
  tabId: 'tab-1',
  kind: LiveSharePageKind.web,
  url: 'http://localhost:5173/',
  fileRootId: null,
  relativePath: null,
  label: 'localhost:5173',
  available: true,
);

const share = SharedLiveShare(
  grantId: 'grant-1',
  title: 'Fixture worktree',
  ownerName: 'Owner',
  organizationName: null,
  hostDeviceId: 'host-1',
  cowork: false,
);

void main() {
  test('the page view stays on the web and answers only its proxy', () {
    final proxy = proxyFor('r4nd0m', 4567);
    bool go(String url, {bool main = true}) =>
        proxiedPageMayNavigate(Uri.parse(url), mainFrame: main);
    expect(go('https://example.com/'), isTrue);
    expect(go('http://localhost:5173/next'), isTrue);
    for (final url in [
      'javascript:alert(1)',
      'file:///etc/hosts',
      'data:text/html,hi',
      'intent://x#Intent;end',
      'about:srcdoc',
    ]) {
      expect(go(url), isFalse, reason: url);
    }
    expect(go('file:///etc/hosts', main: false), isFalse);

    bool answers(String host, String? realm, [int failures = 0]) =>
        proxiedPageAnswersChallenge(
          host: host,
          realm: realm,
          previousFailures: failures,
          proxy: proxy,
        );
    expect(answers('127.0.0.1', 'Live share r4nd0m'), isTrue);
    expect(answers('127.0.0.1', 'Live share r4nd0m', 3), isFalse);
    expect(answers('127.0.0.1', 'Live share other'), isFalse);
    expect(answers('127.0.0.1', null), isFalse);
    expect(answers('example.com', 'Live share r4nd0m'), isFalse);
  });

  test('an ended share keeps its route on the closed proxy until the view '
      'goes, then nothing is left', () async {
    final data = ScriptedWebData();
    final marker = MemoryRouteMarker();
    final storage = SharedProxiedPageStorage(data, marker);
    final view = ScriptedView(proxyFor('first', 4567));
    final model = LiveShareViewerModel(
      share: share,
      open: (grantId, hostDeviceId) async {
        expect((grantId, hostDeviceId), ('grant-1', 'host-1'));
        return view;
      },
      storage: storage,
    );

    await model.start();
    expect(data.log, ['clear data', 'route 4567']);
    expect(model.proxy, isNull, reason: 'no page before the first state');

    view.states$.add(
      viewState(LiveShareStatus.connected, pages: [webPage], shown: webPage),
    );
    await pumpEventQueue();
    expect(model.proxy?.port, 4567);

    view.states$.add(viewState(LiveShareStatus.removed));
    await pumpEventQueue();
    expect(view.closed, isTrue);
    expect(model.proxy, isNull);
    expect(model.ended, isTrue);
    expect(data.route?.port, 4567, reason: 'the route stays on the dead port');
    expect(data.log.last, 'clear data');

    model.dispose();
    await pumpEventQueue();
    expect(data.route, isNull);
    expect(data.log.sublist(data.log.length - 2), ['unroute', 'clear data']);
    expect(marker.value, isFalse, reason: 'nothing left for the next launch');
  });

  test('only a view the app was killed during is cleared at the next '
      'launch', () async {
    final marker = MemoryRouteMarker();
    final fresh = ScriptedWebData();
    await SharedProxiedPageStorage(fresh, marker).clearLeftOpen();
    expect(fresh.log, isEmpty, reason: 'nothing was left open');

    await SharedProxiedPageStorage(
      ScriptedWebData(),
      marker,
    ).route(proxyFor('first', 4567));
    expect(marker.value, isTrue);

    final next = ScriptedWebData();
    final relaunched = SharedProxiedPageStorage(next, marker);
    await relaunched.clearLeftOpen();
    expect(next.log, ['unroute', 'clear data']);
    expect(marker.value, isFalse);
    await relaunched.clearLeftOpen();
    expect(next.log, hasLength(2));
  });

  test('a closing view never undoes the next view, and sign-out clears the '
      'data but leaves the route to the view that owns it', () async {
    final data = ScriptedWebData();
    final storage = SharedProxiedPageStorage(data, MemoryRouteMarker());
    final first = ScriptedView(proxyFor('first', 4567));
    final second = ScriptedView(proxyFor('second', 5678));
    final views = [first, second];
    LiveShareViewerModel open() => LiveShareViewerModel(
      share: share,
      open: (_, _) async => views.removeAt(0),
      storage: storage,
    );

    final a = open();
    await a.start();
    final b = open();
    await b.start();
    a.dispose();
    await pumpEventQueue();
    expect(first.closed, isTrue);
    expect(data.route?.port, 5678, reason: 'the second view keeps its route');
    expect(data.log, ['clear data', 'route 4567', 'clear data', 'route 5678']);

    await storage.clear();
    expect(data.route?.port, 5678);
    expect(data.log.last, 'clear data');
    b.dispose();
    await pumpEventQueue();
    expect(second.closed, isTrue);
    expect(data.route, isNull);
    expect(data.log.where((e) => e == 'unroute'), hasLength(1));

    await storage.clear();
    expect(data.log.sublist(data.log.length - 2), ['unroute', 'clear data']);
  });

  test('a phone that cannot route its page view shows no page', () async {
    final data = ScriptedWebData(isSupported: false);
    final view = ScriptedView(proxyFor('first', 4567));
    final model = LiveShareViewerModel(
      share: share,
      open: (_, _) async => view,
      storage: SharedProxiedPageStorage(data, MemoryRouteMarker()),
    );
    await model.start();
    view.states$.add(
      viewState(LiveShareStatus.connected, pages: [webPage], shown: webPage),
    );
    await pumpEventQueue();
    expect(model.proxy, isNull);
    expect(data.log, isEmpty);
    expect(model.browserUnsupported, isTrue);
    model.dispose();
    expect(view.closed, isTrue);
  });

  group('a web preview of the computer\'s dev servers', () {
    test('finds dev servers as the desktop does, on localhost only', () {
      final found = previewServers([
        const PreviewScriptView(
          name: 'Launch-Web',
          patterns: [
            PreviewPatternView(
              pattern: r'-\sLocal:\s+(http://localhost:\d+)',
              label: 'Web',
            ),
          ],
          lines: [
            'vite v5',
            '\x1b[32m  - Local:   http://localhost:5173\x1b[0m',
            '  - Local:   http://localhost:5173',
          ],
        ),
        const PreviewScriptView(
          name: 'API',
          patterns: [
            PreviewPatternView(pattern: r'(https?://[^\s]+)', label: null),
            PreviewPatternView(pattern: r'never(', label: 'Broken'),
          ],
          lines: [
            'listening on http://0.0.0.0:8080/api and http://192.168.1.5:8080',
            'docs at https://example.com/docs',
            'also http://127.0.0.1:9229',
          ],
        ),
        PreviewScriptView(
          name: 'Many',
          patterns: const [
            PreviewPatternView(pattern: r'http://localhost:\d+', label: null),
          ],
          lines: [for (var i = 0; i < 12; i++) 'http://localhost:${4000 + i}'],
        ),
      ]);
      expect(found.take(3), const [
        PreviewServer(url: 'http://localhost:5173/', label: 'Web'),
        PreviewServer(url: 'http://localhost:8080/api', label: 'API'),
        PreviewServer(url: 'http://127.0.0.1:9229/', label: 'API'),
      ]);
      expect(found.skip(3), hasLength(8), reason: 'at most 8 per script');

      expect(previewUrl('3000'), 'http://localhost:3000/');
      expect(
        previewUrl(' http://[::1]:5173/app '),
        'http://localhost:5173/app',
      );
      expect(previewUrl('http://127.0.0.2:3000'), 'http://localhost:3000/');
      expect(previewUrl('http://127.0.0.1:3000'), 'http://127.0.0.1:3000/');
      expect(previewUrl('http://127.1.2.300:3000'), isNull);
      expect(typedPreviewUrl(' localhost:5173 '), 'http://localhost:5173/');
      expect(
        typedPreviewUrl('127.0.0.1:8080/app'),
        'http://127.0.0.1:8080/app',
      );
      expect(typedPreviewUrl('3000'), 'http://localhost:3000/');
      for (final typed in ['example.com:3000', '192.168.1.5:3000', 'ftp://x']) {
        expect(typedPreviewUrl(typed), isNull, reason: typed);
      }
      expect(
        previewUrl('http://dev:secret@localhost:3000/x'),
        'http://localhost:3000/x',
      );
      for (final typed in [
        '0',
        '70000',
        'http://192.168.1.5:3000',
        'https://example.com',
        'file:///etc/hosts',
        'localhost:3000',
      ]) {
        expect(previewUrl(typed), isNull, reason: typed);
      }

      bool go(String url, {bool main = true}) =>
          previewMayNavigate(Uri.parse(url), mainFrame: main);
      expect(go('http://localhost:5173/next'), isTrue);
      expect(go('http://app.localhost:3000/'), isTrue);
      expect(go('https://127.0.0.1:8443/'), isTrue);
      expect(go('about:blank'), isTrue);
      for (final url in [
        'https://example.com/',
        'http://192.168.1.10/',
        'http://127.0.0.1.example.com/',
        'javascript:alert(1)',
        'file:///etc/hosts',
        'data:text/html,hi',
      ]) {
        expect(go(url), isFalse, reason: url);
      }
      expect(go('https://cdn.example.com/a.js', main: false), isTrue);
    });

    test('loads only through its own routed proxy, wipes when its '
        'connection ends, and leaves nothing once it goes', () async {
      final data = ScriptedWebData();
      final marker = MemoryRouteMarker();
      final preview = ScriptedComputerPreview(
        SharedProxiedPageStorage(data, marker),
        ScriptedPreview(PreviewStatus.open, proxyFor('Preview r4nd0m', 6000)),
      );
      final model = ComputerPreviewModel(
        preview: preview,
        projectId: 'p1',
        worktreeId: 'w1',
      );
      await Future.wait([model.start(), model.start()]);
      expect(preview.opens, 1, reason: 'a second start while opening waits');
      expect(model.phase, PreviewPhase.open);
      expect(data.log, ['clear data', 'route 6000']);
      expect(marker.value, isTrue);
      expect(model.proxy?.port, 6000);
      expect(preview.asked, [('p1', 'w1')]);
      expect(model.url, 'http://localhost:5173/', reason: 'the first found');

      expect(model.enter('nope'), isFalse);
      expect(model.enter('3001'), isTrue);
      expect(model.url, 'http://localhost:3001/');
      final reloads = model.reloads;
      model.reload();
      model.select('http://localhost:3001/');
      expect(model.reloads, reloads + 2, reason: 'reselecting reloads');

      preview.view.end();
      await pumpEventQueue();
      expect(model.phase, PreviewPhase.ended);
      expect(model.proxy, isNull);
      expect(preview.view.closed, isTrue);
      expect(
        data.route?.port,
        6000,
        reason: 'the route stays on the dead port',
      );
      expect(data.log.last, 'clear data');

      model.dispose();
      await pumpEventQueue();
      expect(data.route, isNull);
      expect(data.log.sublist(data.log.length - 2), ['unroute', 'clear data']);
      expect(marker.value, isFalse);
    });

    test('loads nothing when the computer doesn\'t share, the phone can\'t '
        'route, or routing fails, and closes what it opened', () async {
      final off = ScriptedComputerPreview(
        SharedProxiedPageStorage(ScriptedWebData(), MemoryRouteMarker()),
        ScriptedPreview(PreviewStatus.off, null),
      );
      final offModel = ComputerPreviewModel(
        preview: off,
        projectId: 'p1',
        worktreeId: 'w1',
      );
      await offModel.start();
      expect(offModel.phase, PreviewPhase.off);
      expect(offModel.proxy, isNull);
      expect(off.view.closed, isTrue);
      expect(off.asked, isEmpty, reason: 'no scripts read while off');
      offModel.dispose();

      final unrouted = ScriptedWebData(isSupported: false);
      final unsupported = ScriptedComputerPreview(
        SharedProxiedPageStorage(unrouted, MemoryRouteMarker()),
        ScriptedPreview(PreviewStatus.open, proxyFor('Preview a', 6001)),
      );
      final unsupportedModel = ComputerPreviewModel(
        preview: unsupported,
        projectId: 'p1',
        worktreeId: 'w1',
      );
      await unsupportedModel.start();
      expect(unsupportedModel.phase, PreviewPhase.unsupported);
      expect(unsupported.opened, isFalse, reason: 'never asks the computer');
      expect(unrouted.log, isEmpty);
      unsupportedModel.dispose();

      final refused = ScriptedWebData(routeFails: true);
      final marker = MemoryRouteMarker();
      final storage = SharedProxiedPageStorage(refused, marker);
      final failing = ScriptedComputerPreview(
        storage,
        ScriptedPreview(PreviewStatus.open, proxyFor('Preview b', 6002)),
      );
      final failingModel = ComputerPreviewModel(
        preview: failing,
        projectId: 'p1',
        worktreeId: 'w1',
      );
      await failingModel.start();
      expect(failingModel.phase, PreviewPhase.failed);
      expect(failingModel.proxy, isNull);
      expect(failing.view.closed, isTrue, reason: 'its preview is closed');
      expect(refused.route, isNull, reason: 'a half-set route is removed');
      expect(marker.value, isFalse);
      failingModel.dispose();
      await pumpEventQueue();
      refused.routeFails = false;
      await storage.route(proxyFor('Preview c', 6003));
      await storage.wipe(proxyFor('Preview b', 6002));
      expect(
        refused.log.last,
        'route 6003',
        reason: 'the failed one owns none',
      );
    });

    testWidgets('leaves nothing its page saved while it was still closing', (
      tester,
    ) async {
      final pages = FakeArtifactPages.install();
      final marker = MemoryRouteMarker();
      final preview = ScriptedComputerPreview(
        SharedProxiedPageStorage(
          PlatformProxiedPageWebData(pages.routes),
          marker,
        ),
        ScriptedPreview(PreviewStatus.open, proxyFor('Preview e', 6005)),
      );
      await tester.pumpWidget(
        pages.provide(
          MaterialApp(
            theme: AppTheme.light,
            home: ComputerPreviewScreen(
              preview: preview,
              projectId: 'p1',
              worktreeId: 'w1',
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(pages.open, hasLength(1));
      const routed = 'http://127.0.0.1:6005 true [] with 0 open';
      expect(pages.routed, [routed]);

      final closing = pages.closing = Completer();
      await tester.pumpWidget(const SizedBox());
      await tester.pumpAndSettle();
      expect(pages.open, isEmpty);
      pages.saved.addAll({'cookies', 'storage'});
      await tester.pumpAndSettle();
      expect(pages.routed, [routed]);
      expect(marker.value, isTrue);

      closing.complete();
      await tester.pumpAndSettle();
      expect(pages.routed, [routed, 'open with 0 open']);
      expect(pages.saved, isEmpty);
      expect(marker.value, isFalse);
    });

    testWidgets('explains at phone width why nothing loads, and offers a '
        'port when no script printed a server', (tester) async {
      tester.view.physicalSize = const Size(390 * 3, 844 * 3);
      tester.view.devicePixelRatio = 3;
      addTearDown(tester.view.reset);
      Future<void> show(ScriptedComputerPreview preview) async {
        await tester.pumpWidget(
          MaterialApp(
            theme: AppTheme.light,
            home: ComputerPreviewScreen(
              key: ObjectKey(preview),
              preview: preview,
              projectId: 'p1',
              worktreeId: 'w1',
              computerName: 'Studio Mac',
            ),
          ),
        );
        await tester.pumpAndSettle();
      }

      await show(
        ScriptedComputerPreview(
          SharedProxiedPageStorage(ScriptedWebData(), MemoryRouteMarker()),
          ScriptedPreview(PreviewStatus.off, null),
        ),
      );
      expect(find.byKey(const ValueKey('preview-off')), findsOneWidget);
      expect(find.textContaining(previewConsentLabel), findsOneWidget);
      expect(
        find.textContaining('this computer may need an update'),
        findsOneWidget,
      );
      expect(find.byKey(const ValueKey('preview-page')), findsNothing);
      expect(tester.takeException(), isNull);

      final unavailable = ScriptedComputerPreview(
        SharedProxiedPageStorage(ScriptedWebData(), MemoryRouteMarker()),
        ScriptedPreview(PreviewStatus.off, null),
        failure: const CoreFailure(
          kind: FailureKind.refused,
          code: 'capability_unavailable',
        ),
      );
      await show(unavailable);
      expect(find.byKey(const ValueKey('preview-unavailable')), findsOneWidget);
      expect(find.textContaining(previewConsentLabel), findsNothing);
      await tester.tap(find.text('Try again'));
      await tester.pumpAndSettle();
      expect(unavailable.opens, 2);

      final none = ScriptedComputerPreview(
        SharedProxiedPageStorage(ScriptedWebData(), MemoryRouteMarker()),
        ScriptedPreview(PreviewStatus.open, proxyFor('Preview d', 6004)),
        scripts: const [],
      );
      await show(none);
      expect(find.byKey(const ValueKey('preview-no-servers')), findsOneWidget);
      expect(find.byKey(const ValueKey('preview-page')), findsNothing);
      await tester.enterText(
        find.descendant(
          of: find.byKey(const ValueKey('preview-port')),
          matching: find.byType(EditableText),
        ),
        'not a port',
      );
      await tester.tap(find.byKey(const ValueKey('preview-open-port')));
      await tester.pump();
      expect(
        find.textContaining('Enter a port or localhost address'),
        findsOneWidget,
      );
      expect(tester.takeException(), isNull);

      tester.view.physicalSize = const Size(390 * 3, 360 * 3);
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const ValueKey('preview-servers')));
      await tester.pumpAndSettle();
      final sheet = find.byKey(const ValueKey('preview-servers-sheet'));
      expect(sheet, findsOneWidget);
      expect(tester.takeException(), isNull, reason: 'a short sheet scrolls');
      final open = find.descendant(
        of: sheet,
        matching: find.byKey(const ValueKey('preview-open-port')),
      );
      await tester.scrollUntilVisible(
        open,
        48,
        scrollable: find
            .descendant(of: sheet, matching: find.byType(Scrollable))
            .first,
      );
      expect(open.hitTestable(), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
      expect(none.view.closed, isTrue, reason: 'leaving the screen closes it');
    });
  });
}

final class ScriptedPreview implements PreviewHandle {
  ScriptedPreview(this._status, this._proxy);

  PreviewStatus _status;
  final LiveShareProxyView? _proxy;
  final _ended = Completer<void>();
  bool closed = false;

  void end() {
    _status = PreviewStatus.ended;
    if (!_ended.isCompleted) _ended.complete();
  }

  @override
  PreviewStatus status() => _status;
  @override
  Future<void> ended() =>
      _status == PreviewStatus.off ? Future.value() : _ended.future;
  @override
  LiveShareProxyView? proxy() => _status == PreviewStatus.open ? _proxy : null;
  @override
  void close() {
    closed = true;
    end();
  }
}

final class ScriptedComputerPreview implements ComputerPreview {
  ScriptedComputerPreview(
    this.pages,
    this.view, {
    this.scripts = const [
      PreviewScriptView(
        name: 'Launch-Web',
        patterns: [
          PreviewPatternView(
            pattern: r'-\sLocal:\s+(http://localhost:\d+)',
            label: 'Web',
          ),
        ],
        lines: ['  - Local:   http://localhost:5173'],
      ),
    ],
    this.failure,
  });

  @override
  final ProxiedPageStorage pages;
  final ScriptedPreview view;
  final List<PreviewScriptView> scripts;
  final CoreFailure? failure;
  final asked = <(String, String)>[];
  int opens = 0;
  bool get opened => opens > 0;

  @override
  Future<PreviewHandle> open() async {
    opens++;
    if (failure case final failure?) throw failure;
    return view;
  }

  @override
  Future<List<PreviewScriptView>> servers(
    String projectId,
    String worktreeId,
  ) async {
    asked.add((projectId, worktreeId));
    return scripts;
  }
}
