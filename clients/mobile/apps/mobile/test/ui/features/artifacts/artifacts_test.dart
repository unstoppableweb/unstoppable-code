import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:math' as math;

import 'package:computer_connect_core/computer_connect_core.dart'
    show LiveShareProxyView;
import 'package:crypto/crypto.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_inappwebview/flutter_inappwebview.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:mobile/app/artifacts_binding.dart';
import 'package:mobile/app/proxied_page_web_data.dart';
import 'package:mobile/data/models/auth_session.dart';
import 'package:mobile/data/models/auth_user.dart';
import 'package:mobile/data/models/chat_visual.dart';
import 'package:mobile/data/models/shared_artifact.dart';
import 'package:mobile/data/repositories/auth_repository.dart';
import 'package:mobile/data/services/api_client.dart';
import 'package:mobile/data/services/shared_artifacts_api_service.dart';
import 'package:mobile/services/downloads_platform.dart';
import 'package:mobile/services/link_sharer.dart';
import 'package:mobile/ui/core/artifacts/artifact_host_page.dart';
import 'package:mobile/ui/core/artifacts/artifact_no_files_script.dart';
import 'package:mobile/ui/core/artifacts/artifact_viewer_scaffold.dart';
import 'package:mobile/ui/core/artifacts/artifact_web_view.dart';
import 'package:mobile/ui/core/artifacts/artifacts_scope.dart';
import 'package:mobile/ui/core/chat/visuals/chat_visual_viewer.dart';
import 'package:mobile/ui/core/file_viewer/file_viewer_page_view.dart';
import 'package:mobile/ui/core/file_viewer/file_viewer_source.dart';
import 'package:mobile/ui/core/file_viewer/file_viewer_view_model.dart';
import 'package:mobile/ui/core/proxied_page/proxied_page_policy.dart';
import 'package:mobile/ui/core/proxied_page/proxied_web_view.dart';
import 'package:mobile/ui/core/theme.dart';
import 'package:mobile/ui/core/web_page_routes.dart';
import 'package:mobile/ui/core/widgets/message_markdown.dart';
import 'package:mobile/ui/features/artifacts/artifact_card.dart';
import 'package:mobile/ui/features/artifacts/artifact_files.dart';
import 'package:mobile/ui/features/artifacts/artifact_images.dart';
import 'package:mobile/ui/features/artifacts/artifact_pdf_view.dart';
import 'package:mobile/ui/features/artifacts/artifacts_screen.dart';
import 'package:mobile/ui/features/artifacts/artifacts_session.dart';
import 'package:mobile/ui/features/auth/view_models/auth_view_model.dart';
import 'package:mobile/ui/features/home/authenticated_shell.dart';
import 'package:mobile/ui/features/home/home_tab.dart';
import 'package:mobile/ui/features/home/views/widgets/home_tab_stack.dart';
import 'package:path_provider/path_provider.dart';
import 'package:provider/provider.dart';

import '../../../support/fake_artifact_page.dart';
import '../../../support/plain_png.dart';
import '../../../support/tiny_png.dart';

const _root = '/api/v1/mobile-artifacts';

String idOf(int number) =>
    '00000000-0000-4000-8000-${'$number'.padLeft(12, '0')}';

Future<void> _settle(WidgetTester tester) async {
  for (var i = 0; i < 12; i++) {
    await tester.runAsync(
      () => Future<void>.delayed(const Duration(milliseconds: 10)),
    );
    await tester.pump(const Duration(milliseconds: 100));
  }
}

Future<void> _until(WidgetTester tester, bool Function() done) async {
  for (var i = 0; i < 500 && !done(); i++) {
    await tester.runAsync(
      () => Future<void>.delayed(const Duration(milliseconds: 10)),
    );
    await tester.pump(const Duration(milliseconds: 10));
  }
  await _settle(tester);
}

final class _AuthRepository implements AuthRepository {
  @override
  Future<AuthSession> signIn({
    required String email,
    required String password,
  }) async => AuthSession(
    token: 'token',
    user: AuthUser(
      id: email,
      email: '$email@example.test',
      emailVerified: true,
      name: email,
      image: null,
      role: 'user',
      status: 'ACTIVE',
      twoFactorEnabled: false,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    ),
  );

  @override
  Future<void> signOut() async {}

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

final class _Sharer implements LinkSharer {
  final shared = <String>[];

  @override
  Future<void> share({
    required String text,
    String? subject,
    Rect? origin,
  }) async => shared.add(text);
}

final class _Phone implements DownloadsPlatform {
  final opened = <File>[];
  final closed = <String>[];
  bool opensPdfs = true;
  PlatformException? failure;

  @override
  Future<bool> openFile({
    required String path,
    required String mimeType,
  }) async {
    opened.add(File(path));
    if (failure case final failure?) throw failure;
    return opensPdfs;
  }

  @override
  Future<void> closeFile({required String path}) async =>
      closed.add(File(path).existsSync() ? path : 'already deleted');

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

final class _Web {
  final origin = 'https://app.example.test';
  final requests = <http.Request>[];
  final artifacts = <String, Map<String, Object?>>{};
  final bytes = <String, Uint8List>{};
  final pages = <String, Map<String, Object?>>{};
  bool enabled = true;
  String? refused;
  bool turnsOff = false;
  Completer<void>? checking;
  bool offline = false;
  String? failsAt;
  String? busy;
  int busyFor = 0;
  String token = 'first';
  void Function()? onContent;
  Object? failure;
  Completer<void>? held;
  final aborted = <String>[];
  Completer<void>? postersHeld;
  Completer<void>? contentHeld;
  bool Function()? full;
  int retryAfter = 1;
  int posterReads = 0;
  int mostPosterReads = 0;

  void add(
    int number,
    String title,
    String kind,
    String mediaType,
    String body, {
    Uint8List? served,
    Map<String, Object?> more = const {},
  }) {
    final content = utf8.encode(body);
    artifacts[idOf(number)] = {
      'id': idOf(number),
      'title': title,
      'kind': kind,
      'shareScope': 'private',
      'updatedAt': '2026-12-26T09:00:00.000Z',
      if (kind != 'live')
        'latestRevision': {
          'sha256': '${sha256.convert(content)}',
          'byteLength': content.length,
          'mediaType': mediaType,
        },
      ...more,
    };
    bytes[idOf(number)] = served ?? content;
  }

  Future<http.Response> answer(http.Request request) async {
    requests.add(request);
    await held?.future;
    if (failure case final failure?) throw failure;
    if (offline) throw http.ClientException('offline');
    final path = request.url.path;
    if (path == busy) {
      return http.Response('{}', 503, headers: {'retry-after': '$busyFor'});
    }
    if (path == refused) {
      return turnsOff
          ? _json({'code': 'mobile_artifacts_unavailable'}, status: 404)
          : _json({'error': 'Unauthorized'}, status: 401);
    }
    if (path == '$_root/availability') {
      await checking?.future;
      return _json({'enabled': enabled});
    }
    if (!enabled) {
      return _json({'code': 'mobile_artifacts_unavailable'}, status: 404);
    }
    if (path == _root) {
      final query = request.url.queryParameters;
      if (failsAt != null && failsAt == query['cursor']) {
        throw http.ClientException('offline');
      }
      return _json(
        pages['${query['view']}/${query['cursor'] ?? ''}'] ??
            {'artifacts': <Object>[], 'nextCursor': null},
      );
    }
    final [id, ...rest] = path.substring(_root.length + 1).split('/');
    final artifact = artifacts[id];
    if (artifact == null) return _json({'error': 'Not found'}, status: 404);
    if (rest.isEmpty) return _json(artifact);
    if (rest.last == 'poster') {
      mostPosterReads = math.max(mostPosterReads, ++posterReads);
      await postersHeld?.future;
      posterReads--;
    } else if (full?.call() ?? false) {
      return http.Response('', 429, headers: {'retry-after': '$retryAfter'});
    } else {
      await contentHeld?.future;
    }
    onContent?.call();
    return http.Response.bytes(bytes[id]!, 200);
  }

  http.Response _json(Map<String, Object?> body, {int status = 200}) =>
      http.Response(jsonEncode(body), status);

  Iterable<http.Request> reads(String path) =>
      requests.where((request) => request.url.path == '$_root$path');
}

final class _Transport extends http.BaseClient {
  _Transport(this.web);

  final _Web web;
  late final _client = MockClient(web.answer);

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) {
    if (request case http.Abortable(:final abortTrigger?)) {
      unawaited(abortTrigger.then((_) => web.aborted.add(request.url.path)));
    }
    return _client.send(request);
  }
}

final class _SlowDisk extends IOOverrides {
  final ready = Completer<void>();
  int writes = 0;

  @override
  File createFile(String path) => _SlowFile(super.createFile(path), this);
}

final class _SlowFile extends Fake implements File {
  _SlowFile(this.file, this.disk);

  final File file;
  final _SlowDisk disk;

  @override
  String get path => file.path;

  @override
  Future<File> writeAsBytes(
    List<int> bytes, {
    FileMode mode = FileMode.write,
    bool flush = false,
  }) async {
    disk.writes++;
    await disk.ready.future;
    return file.writeAsBytes(bytes, mode: mode, flush: flush);
  }
}

final class _App {
  _App(this.tester);

  final WidgetTester tester;
  final web = _Web();
  final pages = FakeArtifactPages.install();
  final sharer = _Sharer();
  final phone = _Phone();
  final reports = <String>[];
  bool hasTemporaryDirectory = true;
  final temporary = Directory.systemTemp.createTempSync('artifacts');
  final links = <String>[];
  final navigator = GlobalKey<NavigatorState>();
  MockClientHandler picture = (_) async => http.Response('', 404);

  late final session = ArtifactsSession(
    ports: (
      openSource: () => SharedArtifactsApiService(
        apiClient: ApiClient(
          baseUrl: web.origin,
          httpClient: _Transport(web),
          tokenProvider: () => web.token,
        ),
      ),
      images: ArtifactImages(
        client: MockClient((request) => picture(request)),
        appOrigin: web.origin,
      ),
      sharer: sharer,
      files: ArtifactFiles(
        platform: phone,
        temporaryDirectory: () async => hasTemporaryDirectory
            ? temporary
            : throw MissingPlatformDirectoryException('/data/user/0'),
        report: _report,
      ),
      openLink: (url) async => links.add(url),
      appOrigin: web.origin,
      report: _report,
    ),
  );

  void _report(Object error, StackTrace stack) => reports.add('$error');

  Future<void> start({
    Widget? home,
    double textScale = 1,
    bool accessible = false,
  }) async {
    tester.view.physicalSize = const Size(390, 844);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    addTearDown(() => temporary.deleteSync(recursive: true));
    session.signedInAs('user-1');
    await settle();
    await tester.pumpWidget(
      pages.provide(
        ArtifactsScope(
          access: session,
          child: MaterialApp(
            navigatorKey: navigator,
            theme: AppTheme.light,
            builder: (context, child) => MediaQuery(
              data: MediaQuery.of(context).copyWith(
                textScaler: TextScaler.linear(textScale),
                accessibleNavigation: accessible,
              ),
              child: child!,
            ),
            home:
                home ??
                ArtifactsScreen(
                  session: session,
                  active: true,
                  now: () => DateTime.utc(2026, 12, 26, 11),
                ),
          ),
        ),
      ),
    );
    await settle();
  }

  Future<void> settle() => _settle(tester);

  Future<void> until(bool Function() done) => _until(tester, done);

  Future<void> open(int number) async {
    session.openArtifact(navigator.currentContext!, (
      id: idOf(number),
      page: null,
      fragment: null,
    ));
    await settle();
  }

  Future<void> ask(Map<String, Object?> request, {bool tap = true}) async {
    pages.single.request = request;
    if (tap) await tester.tapAt(const Offset(195, 500));
    await settle();
  }

  Future<void> stop() async {
    await tester.pumpWidget(const SizedBox());
    session.dispose();
    await tester.pump(const Duration(seconds: 2));
  }
}

void main() {
  setUp(rootBundle.clear);

  testWidgets('Mine and Shared with me are listed in pages, and a failed '
      'read can be tried again', (tester) async {
    final app = _App(tester);
    for (var i = 1; i <= 24; i++) {
      app.web.add(i, 'Report $i', 'html', 'text/html', 'x');
    }
    final all = app.web.artifacts.values.toList();
    app.web.pages['mine/'] = {
      'artifacts': [
        ...all.take(20),
        {'id': 'unknown', 'kind': 'hologram'},
      ],
      'nextCursor': 'page-2',
    };
    app.web.pages['mine/page-2'] = {
      'artifacts': all.skip(19).toList(),
      'nextCursor': null,
    };
    app.web.add(
      40,
      'Team dashboard',
      'live',
      '',
      '',
      more: {
        'shareScope': 'team',
        'owner': {'name': 'Design'},
        'createdBy': {'name': 'Sam Rivera'},
        'live': {'connected': true},
      },
    );
    app.web.pages['sharedWithMe/'] = {
      'artifacts': [app.web.artifacts[idOf(40)]],
      'nextCursor': null,
    };
    app.web.offline = true;
    await app.start();
    expect(app.session.enabled, isFalse);
    await tester.pump(app.session.retryAfter);
    await app.settle();
    expect(app.reports, ['SharedArtifactException(offline)']);

    app.web.offline = false;
    await tester.pump(app.session.retryAfter);
    await app.settle();
    expect(app.session.enabled, isTrue);

    expect(find.text("You're offline"), findsOneWidget);
    await tester.tap(find.text('Try again'));
    await app.settle();
    expect(find.text('Report 1'), findsOneWidget);
    expect(find.text('Web page · Private'), findsWidgets);
    expect(find.text('Updated 2h ago'), findsWidgets);

    await tester.scrollUntilVisible(
      find.text('Report 24'),
      600,
      scrollable: find.byType(Scrollable).first,
    );
    await app.settle();
    expect(find.text('Report 24'), findsOneWidget);
    expect(
      app.web
          .reads('')
          .map((read) => read.url.queryParameters['cursor'])
          .nonNulls,
      ['page-2'],
    );

    await tester.drag(find.byType(CustomScrollView), const Offset(0, 8000));
    await app.settle();
    await tester.tap(find.text('Shared with me'));
    await app.settle();
    expect(find.text('Report 1'), findsNothing);
    expect(find.text('Live app · Design'), findsOneWidget);
    expect(find.text('Online · Updated 2h ago · by Sam Rivera'), findsOne);
    await tester.tap(find.text('Team dashboard'));
    await app.settle();
    expect(app.links, ['https://app.example.test/share/artifacts/${idOf(40)}']);
    expect(app.pages.opened, isEmpty);
    await app.stop();
  });

  testWidgets('a check that fails or stalls does not stop the next one', (
    tester,
  ) async {
    final app = _App(tester);
    Future<void> retry() async {
      await tester.pump(app.session.retryAfter);
      await app.settle();
    }

    app.web.failure = const HandshakeException();
    await app.start();
    expect(app.reports, ['SharedArtifactException(offline)']);
    app.web.failure = StateError('unexpected');
    await retry();
    expect(app.reports.last, 'Bad state: unexpected');
    app.web
      ..failure = null
      ..held = Completer();
    await retry();
    expect(app.web.aborted, isEmpty);
    app.web.held = null;
    await tester.pump(SharedArtifactsApiService.readTimeout);
    await app.settle();
    expect(app.web.aborted, contains('$_root/availability'));
    expect(app.session.enabled, isFalse);

    await retry();
    expect(app.session.enabled, isTrue);
    await app.stop();
  });

  testWidgets('a read never retries as the next person to sign in', (
    tester,
  ) async {
    final app = _App(tester);
    app.web.add(1, 'Report', 'html', 'text/html', '<h1>Q4</h1>');
    await app.start(
      home: Builder(
        builder: (context) {
          ArtifactsScope.maybeOf(context);
          return app.session.buildList(active: true);
        },
      ),
    );
    app.web.busy = '$_root/${idOf(1)}';
    app.session.openArtifact(app.navigator.currentContext!, (
      id: idOf(1),
      page: null,
      fragment: null,
    ));
    await tester.pump();
    await tester.pump();
    List<String?> sent() => [
      for (final read in app.web.reads('/${idOf(1)}'))
        read.headers['Authorization'],
    ];
    expect(sent(), ['Bearer first']);

    app.web.token = 'second';
    await tester.pump(const Duration(milliseconds: 250));
    expect(sent(), ['Bearer first', 'Bearer first']);

    app.session.signedInAs('user-2');
    await tester.pump(const Duration(seconds: 1));
    await app.settle();
    expect(sent(), hasLength(2));
    expect(
      app.web.reads('/availability').last.headers['Authorization'],
      'Bearer second',
    );
    expect(app.web.reads('').map((read) => read.headers['Authorization']), [
      'Bearer first',
      'Bearer second',
    ]);

    app.web
      ..busy = null
      ..add(2, 'Changing', 'html', 'text/html', 'new', served: Uint8List(3));
    await app.open(2);
    expect(app.web.reads('/${idOf(2)}/content'), hasLength(2));
    await tester.tap(find.byTooltip('Close'));
    await app.settle();
    app.web.onContent = () => app.session.signedInAs('user-3');
    await app.open(2);
    expect(app.web.reads('/${idOf(2)}/content'), hasLength(3));
    expect(app.web.reads('/${idOf(2)}'), hasLength(3));
    await app.stop();
  });

  testWidgets('posters leave room to open an artifact, and a full server is '
      'asked again when it says', (tester) async {
    final app = _App(tester);
    for (var i = 1; i <= 8; i++) {
      final body = '<h1>Report $i</h1>';
      app.web.add(i, 'Report $i', 'html', 'text/html', body);
      app.web.artifacts[idOf(i)]!['latestRevision'] = {
        'sha256': '${sha256.convert(utf8.encode(body))}',
        'byteLength': body.length,
        'mediaType': 'text/html',
        'poster': {'sha256': '${sha256.convert(utf8.encode(body))}'},
      };
    }
    app.web
      ..pages['mine/'] = {
        'artifacts': app.web.artifacts.values.toList(),
        'nextCursor': null,
      }
      ..postersHeld = Completer();
    await app.start(
      home: Builder(
        builder: (context) {
          ArtifactsScope.maybeOf(context);
          return app.session.buildList(active: true);
        },
      ),
    );
    expect(find.text('Report 5'), findsOneWidget);
    expect(app.web.posterReads, 2);

    DateTime? asked;
    app.web.full = () {
      final now = tester.binding.clock.now();
      return now.difference(asked ??= now) < const Duration(milliseconds: 900);
    };
    await app.open(1);
    await app.settle();
    expect(app.web.reads('/${idOf(1)}/content'), hasLength(2));
    expect(app.pages.single.html, '<h1>Report 1</h1>');
    await tester.tap(find.byTooltip('Close'));
    await app.settle();

    app.web
      ..full = (() => true)
      ..retryAfter = 6;
    await app.open(2);
    await app.settle();
    expect(app.web.reads('/${idOf(2)}/content'), hasLength(1));
    expect(find.text('Try again'), findsOneWidget);
    await tester.tap(find.byTooltip('Close'));
    await app.settle();

    app.web.postersHeld!.complete();
    await app.settle();
    expect(app.web.mostPosterReads, 2);
    expect(app.web.reads('/${idOf(5)}/poster'), hasLength(1));
    await app.stop();
  });

  testWidgets('availability, lists and details are asked again when a failing '
      'server says', (tester) async {
    final web = _Web();
    final source = SharedArtifactsApiService(
      apiClient: ApiClient(baseUrl: web.origin, httpClient: _Transport(web)),
    );
    final reads = <String, Future<Object> Function()>{
      '/availability': source.available,
      '': () => source.list(SharedArtifactView.mine),
      '/${idOf(1)}': () => source.artifact(idOf(1)),
    };
    for (final MapEntry(key: path, value: read) in reads.entries) {
      web
        ..busy = '$_root$path'
        ..busyFor = 5;
      final waited = expectLater(
        read(),
        throwsA(isA<SharedArtifactException>()),
      );
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 4900));
      expect(web.reads(path), hasLength(1), reason: path);
      await tester.pump(const Duration(milliseconds: 200));
      expect(web.reads(path), hasLength(2), reason: path);
      await tester.pump(const Duration(seconds: 5));
      expect(web.reads(path), hasLength(3), reason: path);
      await waited;

      web.busyFor = 6;
      await expectLater(read(), throwsA(isA<SharedArtifactException>()));
      expect(web.reads(path), hasLength(4), reason: path);
    }
  });

  testWidgets('closing an artifact or the list ends what it was reading', (
    tester,
  ) async {
    final app = _App(tester);
    for (var i = 1; i <= 4; i++) {
      final body = '<h1>Report $i</h1>';
      app.web.add(i, 'Report $i', 'html', 'text/html', body);
      app.web.artifacts[idOf(i)]!['latestRevision'] = {
        'sha256': '${sha256.convert(utf8.encode(body))}',
        'byteLength': body.length,
        'mediaType': 'text/html',
        'poster': {'sha256': '${sha256.convert(utf8.encode(body))}'},
      };
    }
    app.web
      ..pages['mine/'] = {
        'artifacts': app.web.artifacts.values.toList(),
        'nextCursor': null,
      }
      ..postersHeld = Completer();
    await app.start();
    expect(app.web.posterReads, 2);

    final details = app.web.held = Completer();
    await app.open(1);
    await tester.tap(find.byTooltip('Close'));
    await app.settle();
    expect(app.web.aborted, ['$_root/${idOf(1)}']);
    app.web.held = null;
    details.complete();
    await app.settle();
    expect(app.web.reads('/${idOf(1)}/content'), isEmpty);

    app.web
      ..aborted.clear()
      ..bytes[idOf(2)] = utf8.encode('<h1>Another</h1>')
      ..contentHeld = Completer();
    await app.open(2);
    expect(app.web.reads('/${idOf(2)}/content'), hasLength(1));
    await tester.tap(find.byTooltip('Close'));
    await app.settle();
    expect(app.web.aborted, ['$_root/${idOf(2)}/content']);
    app.web.contentHeld!.complete();
    await app.settle();
    expect(app.web.reads('/${idOf(2)}'), hasLength(1));

    app.web.aborted.clear();
    await tester.pumpWidget(const SizedBox());
    expect(app.web.aborted, [
      '$_root/${idOf(1)}/poster',
      '$_root/${idOf(2)}/poster',
    ]);
    app.web.postersHeld!.complete();
    await app.settle();
    expect(app.web.reads('/${idOf(3)}/poster'), isEmpty);
    expect(app.reports, isEmpty);
    await app.stop();
  });

  testWidgets('another tab ends what the list was reading, and coming back '
      'reads it again', (tester) async {
    final app = _App(tester);
    for (var i = 1; i <= 4; i++) {
      app.web.add(i, 'Report $i', 'html', 'text/html', '<h1>Report $i</h1>');
      app.web.artifacts[idOf(i)]!['latestRevision'] = {
        'sha256': '${sha256.convert(utf8.encode('<h1>Report $i</h1>'))}',
        'byteLength': 17,
        'mediaType': 'text/html',
        'poster': {'sha256': '${sha256.convert(tinyPngBytes)}'},
      };
      app.web.bytes[idOf(i)] = tinyPngBytes;
    }
    Iterable<http.Request> posters() =>
        app.web.requests.where((read) => read.url.path.endsWith('/poster'));
    app.web
      ..pages['mine/'] = {
        'artifacts': app.web.artifacts.values.toList(),
        'nextCursor': null,
      }
      ..postersHeld = Completer();
    final active = ValueNotifier(true);
    addTearDown(active.dispose);
    await app.start(
      home: ValueListenableBuilder(
        valueListenable: active,
        builder: (context, active, _) {
          ArtifactsScope.maybeOf(context);
          return app.session.buildList(active: active);
        },
      ),
    );
    expect(app.web.posterReads, 2);

    active.value = false;
    await app.settle();
    expect(app.web.aborted, [
      '$_root/${idOf(1)}/poster',
      '$_root/${idOf(2)}/poster',
    ]);
    app.web.postersHeld!.complete();
    app.web.postersHeld = null;
    tester.view.physicalSize = const Size(400, 844);
    await app.settle();
    expect(posters(), hasLength(2));

    active.value = true;
    await tester.pump();
    expect(find.text('Report 1'), findsOneWidget);
    await app.until(() => posters().length == 6);
    await app.settle();
    expect(app.web.reads(''), hasLength(2));
    expect(find.byType(Image), findsNWidgets(4));

    app.web.aborted.clear();
    Map<String, Object?> page(Iterable<int> numbers) => {
      'artifacts': [for (final i in numbers) app.web.artifacts[idOf(i)]],
      'nextCursor': null,
    };
    Future<Completer<void>> comeBack() async {
      active.value = false;
      await tester.pump();
      final held = app.web.held = Completer();
      active.value = true;
      await app.settle();
      return held;
    }

    for (final fails in [false, true]) {
      final last = await comeBack();
      final next = await comeBack();
      final asked = app.web.reads('').length;
      app.web
        ..pages['mine/'] = page([4])
        ..offline = fails;
      last.complete();
      await app.settle();
      unawaited(
        tester
            .widget<RefreshIndicator>(find.byType(RefreshIndicator))
            .onRefresh(),
      );
      await app.settle();
      expect(find.textContaining("Couldn't refresh"), findsNothing);
      expect(find.text('Report 1'), findsOneWidget);
      expect(app.web.reads(''), hasLength(asked));

      app.web
        ..pages['mine/'] = page([1, 2])
        ..offline = false
        ..held = null;
      next.complete();
      await app.settle();
      expect(find.text('Report 1'), findsOneWidget);
      expect(find.text('Report 3'), findsNothing);
      expect(find.byType(Image), findsNWidgets(2));
    }
    expect(app.web.aborted, [_root, _root]);
    expect(posters(), hasLength(6));
    expect(app.session.enabled, isTrue);
    expect(app.reports, isEmpty);
    await app.stop();
  });

  testWidgets('a page that stops answering offers another try, but not for the '
      'time the app was away', (tester) async {
    final app = _App(tester);
    app.web.add(1, 'Signups', 'html', 'text/html', '<h1>Signups</h1>');
    await app.start();
    Future<void> seconds(int count) async {
      for (var i = 0; i < count; i++) {
        await tester.pump(const Duration(seconds: 1));
      }
    }

    void phone(List<AppLifecycleState> states) =>
        states.forEach(tester.binding.handleAppLifecycleStateChanged);

    app.pages.frozen = Completer();
    await app.open(1);
    await seconds(11);
    expect(app.pages.open, isEmpty);
    expect(app.pages.process, isEmpty);
    await tester.tap(find.text('Try again'));
    await app.settle();
    expect(app.pages.single.html, '<h1>Signups</h1>');

    final away = app.pages.frozen = Completer();
    await seconds(5);
    phone([
      AppLifecycleState.inactive,
      AppLifecycleState.hidden,
      AppLifecycleState.paused,
    ]);
    await seconds(60);
    phone([
      AppLifecycleState.hidden,
      AppLifecycleState.inactive,
      AppLifecycleState.resumed,
    ]);
    await seconds(5);
    expect(app.pages.open, hasLength(1));
    app.pages.frozen = null;
    away.complete();
    await seconds(20);
    expect(app.pages.open, hasLength(1));

    app.pages.frozen = Completer();
    await seconds(12);
    expect(app.pages.open, isEmpty);
    expect(find.text('Try again'), findsOneWidget);
    await app.stop();
  });

  testWidgets('an open file and a shared page offer another try when an '
      'artifact ends the process they share', (tester) async {
    final pages = FakeArtifactPages.install();
    final file = FileViewerViewModel(
      source: _NoFiles(),
      path: 'report.html',
      online: false,
    );
    await tester.pumpWidget(
      pages.provide(
        MaterialApp(
          theme: AppTheme.light,
          home: Scaffold(
            body: Column(
              children: [
                Expanded(child: FileViewerPageView(file: file)),
                const Expanded(
                  child: ProxiedWebView(
                    url: 'http://localhost:3000/',
                    failedText: "Couldn't load this page.",
                    proxy: LiveShareProxyView(
                      host: '127.0.0.1',
                      port: 1,
                      username: '',
                      password: '',
                      realm: '',
                    ),
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
    await tester.pump();
    expect(pages.process, hasLength(2));

    pages.endProcess();
    await tester.pump();
    expect(pages.open, isEmpty);
    expect(pages.process, isEmpty);
    expect(find.text("Couldn't show this page"), findsOneWidget);
    expect(find.text("Couldn't load this page."), findsOneWidget);

    await tester.tap(find.text('Try again').first);
    await tester.pump();
    await tester.tap(find.text('Try again'));
    await tester.pump();
    expect(find.text('Try again'), findsNothing);
    expect(pages.process, hasLength(2));
    await tester.pumpWidget(const SizedBox());
    expect(pages.process, isEmpty);
    file.dispose();
  });

  testWidgets('a republished artifact drops the picture it had', (
    tester,
  ) async {
    final app = _App(tester);
    const body = '<h1>Signups</h1>';
    app.web.add(1, 'Signups', 'html', 'text/html', body);
    final artifact = app.web.artifacts[idOf(1)]!;
    final revision = {
      'sha256': '${sha256.convert(utf8.encode(body))}',
      'byteLength': body.length,
      'mediaType': 'text/html',
    };
    Future<void> publish(Object? poster) async {
      artifact['latestRevision'] = {...revision, 'poster': ?poster};
      app.web.pages['mine/'] = {
        'artifacts': [artifact],
        'nextCursor': null,
      };
      unawaited(
        tester
            .widget<RefreshIndicator>(find.byType(RefreshIndicator))
            .onRefresh(),
      );
      await app.settle();
    }

    app.web.pages['mine/'] = {
      'artifacts': [
        {
          ...artifact,
          'latestRevision': {
            ...revision,
            'poster': {'sha256': revision['sha256']},
          },
        },
      ],
      'nextCursor': null,
    };
    await app.start();
    final picture = find.descendant(
      of: find.byType(ArtifactCard),
      matching: find.byType(Image),
    );
    expect(picture, findsOneWidget);

    await publish(null);
    expect(picture, findsNothing);

    await publish({'sha256': revision['sha256']});
    expect(picture, findsOneWidget);

    final next = app.web.bytes[idOf(1)] = utf8.encode('next');
    app.web.postersHeld = Completer();
    await publish({'sha256': '${sha256.convert(next)}'});
    expect(app.web.reads('/${idOf(1)}/poster'), hasLength(2));
    expect(picture, findsNothing);
    app.web.postersHeld!.complete();
    await app.settle();
    expect(picture, findsOneWidget);
    await app.stop();
  });

  testWidgets(
    'a session the server refuses, or a feature it turned off, closes '
    'everything at once, and nothing returns until a check succeeds',
    (tester) async {
      final app = _App(tester);
      for (var i = 1; i <= 24; i++) {
        app.web.add(i, 'Report $i', 'html', 'text/html', '<h1>Report $i</h1>');
      }
      final all = app.web.artifacts.values.toList();
      app.web.pages['mine/'] = {
        'artifacts': [
          {
            ...all.first,
            'latestRevision': {
              'sha256': 'a' * 64,
              'byteLength': 1,
              'mediaType': 'text/html',
              'poster': {'sha256': '${sha256.convert(tinyPngBytes)}'},
            },
          },
          ...all.skip(1).take(19),
        ],
        'nextCursor': 'page-2',
      };
      app.web.bytes[idOf(1)] = tinyPngBytes;

      Future<void> shown() async {
        await app.until(() => find.byType(Image).evaluate().isNotEmpty);
        expect(app.session.enabled, isTrue);
        expect(find.text('Report 1'), findsOneWidget);
        expect(find.byType(Image), findsOneWidget);
      }

      void closed() {
        expect(app.session.enabled, isFalse);
        expect(
          find.textContaining('Report', skipOffstage: false),
          findsNothing,
        );
        expect(find.byType(Image, skipOffstage: false), findsNothing);
        expect(app.pages.open, isEmpty);
        expect(app.navigator.currentState!.canPop(), isFalse);
      }

      const check = '$_root/availability';
      Future<void> refuses(String path, Future<void> Function() ask) async {
        app.web
          ..refused = path
          ..busy = check;
        await ask();
        await app.settle();
        closed();
        app.web.refused = null;
        await tester.pump(app.session.retryAfter);
        await app.settle();
        closed();
        app.web.busy = null;
        await tester.pump(app.session.retryAfter);
        await app.settle();
        await shown();
      }

      await app.start(
        home: Builder(
          builder: (context) =>
              ArtifactsScope.maybeOf(context)?.buildList(active: true) ??
              const SizedBox.shrink(),
        ),
      );
      await shown();

      final list = find.byType(CustomScrollView);
      for (final turnsOff in [false, true]) {
        app.web
          ..turnsOff = turnsOff
          ..refused = '$_root/${idOf(1)}/poster';
        app.session.signedInAs('user-$turnsOff');
        await app.settle();
        closed();
        app.web.refused = null;
        await tester.pump(app.session.retryAfter);
        await app.settle();
        await shown();

        await refuses(
          _root,
          () => tester.fling(list, const Offset(0, 400), 1000),
        );
        await refuses(_root, () => tester.drag(list, const Offset(0, -5000)));
        await refuses('$_root/${idOf(3)}', () async {
          await app.open(2);
          await app.until(() => app.pages.open.isNotEmpty);
          expect(app.pages.single.html, '<h1>Report 2</h1>');
          await app.open(3);
        });
      }

      await app.open(2);
      final checking = app.web.checking = Completer();
      unawaited(app.session.check());
      app.web.refused = '$_root/${idOf(3)}';
      await app.open(3);
      closed();
      app.web.refused = null;
      checking.complete();
      await app.settle();
      closed();
      await tester.pump(app.session.retryAfter);
      await app.settle();
      await shown();

      app.session.refused(app.session.session - 1);
      await app.settle();
      await shown();
      await app.stop();
    },
  );

  testWidgets('a check that takes Artifacts away ends what it was reading '
      'before the next frame', (tester) async {
    final app = _App(tester);
    app.web.add(1, 'Signups', 'html', 'text/html', '<h1>Signups</h1>');
    await app.start();

    Future<void> ends(void Function() change, Duration back) async {
      final held = app.web.contentHeld = Completer();
      app.web.aborted.clear();
      await app.open(1);
      change();
      unawaited(app.session.check());
      await tester.idle();
      expect(app.web.aborted, ['$_root/${idOf(1)}/content']);
      expect(app.session.enabled, isFalse);
      await app.settle();
      expect(app.navigator.currentState!.canPop(), isFalse);

      held.complete();
      app.web
        ..enabled = true
        ..refused = null;
      await tester.pump(back ~/ 2);
      await app.settle();
      expect(app.session.enabled, isFalse);
      await tester.pump(back ~/ 2);
      await app.settle();
      expect(app.session.enabled, isTrue);
    }

    void refuses() => app.web.refused = '$_root/availability';
    await ends(refuses, app.session.retryAfter);
    app.web.turnsOff = true;
    await ends(refuses, app.session.retryAfter);
    await ends(() => app.web.enabled = false, app.session.recheckAfter);
    expect(app.reports, isEmpty);
    await app.stop();
  });

  testWidgets('a visual reaches nothing but its script hosts, and a page with '
      'the open network waits until every visual has ended', (tester) async {
    final app = _App(tester);
    app.web.add(1, 'Signups', 'html', 'text/html', '<h1>Signups</h1>');
    await app.start();
    final visual = _Visual('<h1>Runs</h1>');
    unawaited(
      app.navigator.currentState!.push(
        ChatVisualViewer.route(visual.visual, visual),
      ),
    );
    await app.settle();
    const contained =
        'http://127.0.0.1:1 true '
        '[cdn.jsdelivr.net, unpkg.com, cdnjs.cloudflare.com]';
    expect(app.pages.single.html, '<h1>Runs</h1>');
    expect(app.pages.routed, ['$contained with 0 open']);
    unawaited(PlatformProxiedPageWebData(app.pages.routes).removeRoute());
    await app.settle();
    expect(app.pages.opened, hasLength(1));
    expect(app.pages.routed, hasLength(1));

    final closing = app.pages.closing = Completer();
    await app.open(1);
    expect(app.pages.open, isEmpty);
    expect(app.pages.routed, hasLength(1));
    closing.complete();
    await app.settle();
    expect(app.pages.single.html, '<h1>Signups</h1>');
    expect(app.pages.routed.skip(1), ['open with 0 open']);

    final again = app.pages.closing = Completer();
    await tester.tap(find.byTooltip('Close').last);
    await app.settle();
    expect(app.pages.open, isEmpty);
    again.complete();
    await app.settle();
    expect(app.pages.single.html, '<h1>Runs</h1>');
    expect(app.pages.routed.skip(2), ['$contained with 0 open']);
    await app.stop();
  });

  testWidgets('a page that is gone, or asked to yield, before it is drawn '
      'leaves its route free', (tester) async {
    final app = _App(tester);
    await app.start();
    final routes = app.pages.routes;
    const open = OpenWebPageRoute();
    Future<void> grantedUndrawn(WebPageHold blocker) async {
      await tester.pumpWidget(
        app.pages.provide(
          MaterialApp(
            theme: AppTheme.light,
            home: const ArtifactWebView(
              html: '<h1>Runs</h1>',
              title: 'Runs',
              network: ArtifactNetwork.cdn,
            ),
          ),
        ),
      );
      await app.settle();
      final routed = app.pages.routed.length;
      blocker.release();
      await tester.idle();
      expect(app.pages.routed, hasLength(routed + 1));
      expect(app.pages.opened, isEmpty);
    }

    final first = routes.hold(open);
    await first.granted;
    await grantedUndrawn(first);
    final second = routes.hold(open);
    var granted = 0;
    unawaited(second.granted.then((_) => granted++));
    await app.settle();
    expect(granted, 1);
    expect(app.pages.opened, isEmpty);

    await tester.pumpWidget(const SizedBox());
    await grantedUndrawn(second);
    await tester.pumpWidget(const SizedBox());
    final third = routes.hold(open);
    unawaited(third.granted.then((_) => granted++));
    await app.settle();
    expect(granted, 2);
    third.release();
    await app.stop();
  });

  testWidgets('a page asked to yield for a request that is then dropped leaves '
      'its route free once it closes', (tester) async {
    final app = _App(tester);
    await app.start();
    final routes = app.pages.routes;
    const open = OpenWebPageRoute();
    await tester.pumpWidget(
      app.pages.provide(
        MaterialApp(
          theme: AppTheme.light,
          home: const ArtifactWebView(
            html: '<h1>Runs</h1>',
            title: 'Runs',
            network: ArtifactNetwork.cdn,
          ),
        ),
      ),
    );
    await app.settle();
    expect(app.pages.single.html, '<h1>Runs</h1>');

    final dropped = routes.hold(open);
    await tester.idle();
    dropped.release();
    await app.settle();
    expect(app.pages.single.html, '<h1>Runs</h1>');

    await tester.pumpWidget(const SizedBox());
    final next = routes.hold(open);
    var granted = false;
    unawaited(next.granted.then((given) => granted = given));
    await app.settle();
    expect(granted, isTrue);
    next.release();
    await app.stop();
  });

  testWidgets('a visual opened while a page waits for the open network lets '
      'that page go first', (tester) async {
    final app = _App(tester);
    await app.start();
    Future<void> open(String html) async {
      final visual = _Visual(html);
      unawaited(
        app.navigator.currentState!.push(
          ChatVisualViewer.route(visual.visual, visual),
        ),
      );
      await app.settle();
    }

    await open('<h1>Runs</h1>');
    expect(app.pages.single.html, '<h1>Runs</h1>');
    final closing = app.pages.closing = Completer();
    final waiting = app.pages.routes.hold(const OpenWebPageRoute());
    var granted = false;
    unawaited(waiting.granted.then((given) => granted = given));
    await app.settle();
    await open('<h1>Costs</h1>');
    expect(app.pages.open, isEmpty);
    expect(granted, isFalse);

    closing.complete();
    await app.settle();
    expect(granted, isTrue);
    expect(app.pages.open, isEmpty);
    waiting.release();
    await app.settle();
    expect(app.pages.open.map((page) => page.html), contains('<h1>Costs</h1>'));
    await app.stop();
  });

  testWidgets('a visual whose route cannot be set, or is never freed, offers '
      'another try', (tester) async {
    final app = _App(tester);
    await app.start();
    app.pages.routeFails = true;
    final visual = _Visual('<h1>Runs</h1>');
    unawaited(
      app.navigator.currentState!.push(
        ChatVisualViewer.route(visual.visual, visual),
      ),
    );
    await app.settle();
    expect(app.pages.opened, isEmpty);
    app.pages.routeFails = false;
    final other = app.pages.routes.hold(const OpenWebPageRoute());
    await tester.tap(find.text('Try again'));
    await app.settle();
    expect(find.text('Try again'), findsNothing);
    await tester.pump(WebPageRoutes.limit);
    await app.settle();
    expect(app.pages.opened, isEmpty);
    other.release();
    await tester.tap(find.text('Try again'));
    await app.settle();
    expect(app.pages.single.html, '<h1>Runs</h1>');
    await app.stop();
  });

  testWidgets('a shared page takes the route from an artifact under it and '
      'gives it back', (tester) async {
    final app = _App(tester);
    app.web.add(1, 'Signups', 'html', 'text/html', '<h1>Signups</h1>');
    await app.start();
    await app.open(1);
    expect(app.pages.routed, ['open with 0 open']);
    final data = PlatformProxiedPageWebData(app.pages.routes);
    LiveShareProxyView proxy(int port) => LiveShareProxyView(
      host: '127.0.0.1',
      port: port,
      username: '',
      password: '',
      realm: '$port',
    );

    await data.removeRoute();
    expect(app.pages.routed, hasLength(1));
    var set = false;
    unawaited(data.setRoute(proxy(4001)).then((_) => set = true));
    await app.settle();
    expect(set, isTrue);
    expect(app.pages.open, isEmpty);
    await data.setRoute(proxy(4002));
    expect(app.pages.routed.skip(1), [
      'http://127.0.0.1:4001 true [] with 0 open',
      'http://127.0.0.1:4002 true [] with 0 open',
    ]);

    await data.removeRoute();
    await app.settle();
    expect(app.pages.single.html, '<h1>Signups</h1>');
    expect(app.pages.routed.skip(3), ['open with 0 open']);
    await app.stop();

    await data.setRoute(proxy(4003));
    await data.removeRoute();
    expect(app.pages.routed.last, 'open with 0 open');
    app.pages.routeFails = true;
    await expectLater(
      data.setRoute(proxy(4004)),
      throwsA(isA<WebPageRouteException>()),
    );
    await expectLater(
      data.removeRoute(),
      throwsA(isA<WebPageRouteException>()),
    );
  });

  testWidgets('a shared page keeps its route until it has really closed', (
    tester,
  ) async {
    final pages = FakeArtifactPages.install();
    const proxy = LiveShareProxyView(
      host: '127.0.0.1',
      port: 4001,
      username: '',
      password: '',
      realm: '4001',
    );
    final data = PlatformProxiedPageWebData(pages.routes);
    await data.setRoute(proxy);
    await tester.pumpWidget(
      pages.provide(
        MaterialApp(
          theme: AppTheme.light,
          home: const ProxiedWebView(
            url: 'http://localhost:3000/',
            failedText: "Couldn't load this page.",
            proxy: proxy,
          ),
        ),
      ),
    );
    await _settle(tester);
    expect(pages.open, hasLength(1));

    final closing = pages.closing = Completer();
    await tester.pumpWidget(const SizedBox());
    expect(pages.open, isEmpty);
    var removed = false;
    var granted = false;
    unawaited(data.removeRoute().then((_) => removed = true));
    final next = pages.routes.hold(const HostsWebPageRoute({'cdn.test'}));
    unawaited(next.granted.then((given) => granted = given));
    await _settle(tester);
    expect(removed, isFalse);
    expect(granted, isFalse);
    expect(pages.routed, hasLength(1));

    closing.complete();
    await _settle(tester);
    expect(removed, isTrue);
    expect(granted, isTrue);
    next.release();
  });

  testWidgets(
    'on iOS a visual loads nothing but its script hosts, by rule',
    (tester) async {
      final app = _App(tester);
      app.web.add(1, 'Signups', 'html', 'text/html', '<h1>Signups</h1>');
      await app.start();
      final visual = _Visual('<h1>Runs</h1>');
      unawaited(
        app.navigator.currentState!.push(
          ChatVisualViewer.route(visual.visual, visual),
        ),
      );
      await app.settle();
      bool loads(String url) {
        var allowed = true;
        for (final rule
            in app.pages.opened.last.settings.contentBlockers ?? []) {
          if (RegExp(rule.trigger.urlFilter).hasMatch(url)) {
            allowed = rule.action.type != ContentBlockerActionType.BLOCK;
          }
        }
        return allowed;
      }

      for (final url in [
        'https://cdn.jsdelivr.net/npm/d3',
        'https://unpkg.com/d3',
        'https://cdnjs.cloudflare.com/x.js',
        'about:srcdoc',
        'data:image/png;base64,x',
        'blob:null/1',
      ]) {
        expect(loads(url), isTrue, reason: url);
      }
      for (final url in [
        'https://example.com/',
        'https://unpkg.com.example.com/',
        'https://example.com/https://unpkg.com/',
        'https://unpkgxcom/',
        'http://unpkg.com/',
        'https://unpkg.com:8443/',
        'wss://unpkg.com/',
      ]) {
        expect(loads(url), isFalse, reason: url);
      }
      expect(app.pages.routed, isEmpty);
      await app.open(1);
      expect(app.pages.opened.last.html, '<h1>Signups</h1>');
      expect(loads('https://example.com/'), isTrue);
      await app.stop();
    },
    variant: TargetPlatformVariant.only(TargetPlatform.iOS),
  );

  testWidgets('a web page runs with no way out of its frame', (tester) async {
    final app = _App(tester);
    app.web.add(1, 'Signups', 'html', 'text/html', '<h1>Signups</h1>');
    await app.start();
    await app.open(1);

    final page = app.pages.single;
    expect(page.html, '<h1>Signups</h1>');
    final settings = page.settings;
    expect(settings.javaScriptBridgeEnabled, isFalse);
    expect(settings.cacheEnabled, isFalse);
    expect(settings.sharedCookiesEnabled, isFalse);
    expect(settings.thirdPartyCookiesEnabled, isFalse);
    expect(settings.domStorageEnabled, isFalse);
    expect(settings.allowFileAccess, isFalse);
    expect(settings.allowContentAccess, isFalse);
    expect(settings.allowFileAccessFromFileURLs, isFalse);
    expect(settings.allowUniversalAccessFromFileURLs, isFalse);
    expect(settings.supportMultipleWindows, isFalse);
    expect(settings.javaScriptCanOpenWindowsAutomatically, isFalse);
    expect(page.view.initialUrlRequest, isNull);
    expect(page.view.initialData!.baseUrl, WebUri('about:blank'));

    for (final url in [
      'https://example.com/',
      '${app.web.origin}/',
      'http://127.0.0.1:3000/',
      'file:///etc/passwd',
      'intent://scan/#Intent;end',
      'tel:123',
      'javascript:alert(1)',
      'data:text/html,x',
      'about:srcdoc',
    ]) {
      expect(await page.mayNavigate(url), isFalse, reason: url);
    }
    expect(
      await page.mayNavigate('https://example.com/', mainFrame: false),
      isFalse,
    );
    expect(await page.mayNavigate('about:srcdoc', mainFrame: false), isTrue);
    expect(await page.mayRequest('file:///etc/passwd'), isFalse);
    expect(await page.mayRequest('http://127.0.0.1:3000/'), isFalse);
    expect(
      await page.view.onCreateWindow!(
        page.controller,
        CreateWindowAction(
          windowId: 1,
          isForMainFrame: true,
          request: URLRequest(url: WebUri('https://example.com/')),
        ),
      ),
      isFalse,
    );
    final permission = await page.view.onPermissionRequest!(
      page.controller,
      PermissionRequest(
        origin: WebUri('about:blank'),
        resources: [PermissionResourceType.CAMERA],
      ),
    );
    expect(permission!.action, PermissionResponseAction.DENY);
    final chooser = await page.view.onShowFileChooser!(
      page.controller,
      ShowFileChooserRequest(
        mode: ShowFileChooserRequestMode.OPEN,
        acceptTypes: ['*/*'],
        isCaptureEnabled: false,
      ),
    );
    expect(chooser!.handledByClient, isTrue);
    expect(chooser.filePaths, isNull);
    expect(
      [
        for (final script in page.view.initialUserScripts!)
          if (!script.forMainFrameOnly &&
              script.injectionTime == UserScriptInjectionTime.AT_DOCUMENT_START)
            script.source,
      ],
      [proxiedPageNoWebRtcScript, artifactNoFilesScript],
    );
    for (final request in app.web.requests) {
      expect(request.url.toString(), startsWith(app.web.origin));
    }
    await app.stop();
  });

  testWidgets('a link in a page asks after a tap, and never opens the app', (
    tester,
  ) async {
    final app = _App(tester);
    app.web.add(1, 'Signups', 'html', 'text/html', '<a>Report</a>');
    await app.start();
    await app.open(1);
    Map<String, Object?> link(String url) => {'kind': 'link', 'url': url};

    await app.ask(link('https://example.com/forged'), tap: false);
    app.pages.single.request = link('https://example.com/dragged');
    await tester.dragFrom(const Offset(195, 500), const Offset(0, -200));
    await app.settle();
    final blocked = find.text("This link can't be opened here.");
    expect(blocked, findsNothing);
    for (final url in [
      '${app.web.origin}/settings',
      'https://APP.example.test./settings',
      'http://app.example.test:8080/',
      'https://app\u3002example.test/settings',
      'https://\uff41pp.example.test/settings',
      'https://app\u00ad.example.test/settings',
      'https://user@example.com/',
      'javascript:alert(1)',
      'tel:123',
      'file:///etc/passwd',
    ]) {
      await app.ask(link(url));
      expect(blocked, findsOneWidget);
    }
    expect(find.text('Open this link?'), findsNothing);
    expect(app.links, isEmpty);

    await app.ask(link('https://example.com/elsewhere'));
    expect(find.text('https://example.com/elsewhere'), findsOneWidget);
    await app.ask(link('https://example.com/second'), tap: false);
    await tester.tap(find.text('Cancel'));
    await app.settle();
    expect(find.text('Open this link?'), findsNothing);
    expect(app.links, isEmpty);

    await app.ask(link('https://example.com/report'));
    await tester.tap(find.text('Open link'));
    await app.settle();
    expect(app.links, ['https://example.com/report']);
    await app.stop();
  });

  testWidgets('a Markdown link to the app itself says it cannot open', (
    tester,
  ) async {
    final app = _App(tester);
    final origin = app.web.origin;
    app.web.add(
      1,
      'Notes',
      'markdown',
      'text/markdown',
      '[Download]($origin/download)\n\n[Report](https://example.com/report)',
    );
    await app.start();
    await app.open(1);
    Future<void> tapLink(int paragraph) async {
      final text = find.byType(SelectableText).at(paragraph);
      await tester.tapAt(tester.getTopLeft(text) + const Offset(8, 8));
      await app.settle();
    }

    await tapLink(1);
    expect(app.links, ['https://example.com/report']);
    final blocked = find.text("This link can't be opened here.");
    expect(blocked, findsNothing);
    await tapLink(0);
    expect(blocked, findsOneWidget);
    expect(app.links, hasLength(1));
    await app.stop();
  });

  testWidgets('with a screen reader on, a link without a tap asks first', (
    tester,
  ) async {
    final app = _App(tester);
    app.web.add(1, 'Signups', 'html', 'text/html', '<a>Report</a>');
    await app.start(accessible: true);
    await app.open(1);
    Future<void> follow(String url) =>
        app.ask({'kind': 'link', 'url': url}, tap: false);

    await follow('${app.web.origin}/settings');
    expect(find.text('Open this link?'), findsNothing);

    await follow('https://example.com/first');
    await follow('https://example.com/second');
    expect(find.text('https://example.com/first'), findsOneWidget);
    expect(find.text('https://example.com/second'), findsNothing);
    await tester.tap(find.text('Cancel'));
    await app.settle();
    expect(app.links, isEmpty);

    await follow('https://example.com/report');
    await tester.tap(find.text('Open link'));
    await app.settle();
    expect(app.links, ['https://example.com/report']);

    await follow('https://example.com/later');
    expect(find.text('Open this link?'), findsOneWidget);
    app.session.signedInAs('user-2');
    await app.settle();
    expect(find.text('Open this link?'), findsNothing);
    expect(app.navigator.currentState!.canPop(), isFalse);
    expect(app.links, hasLength(1));
    await app.stop();
  });

  testWidgets('bytes that do not match their size and hash never render', (
    tester,
  ) async {
    final app = _App(tester);
    app.web
      ..add(
        1,
        'Same size',
        'html',
        'text/html',
        '<p>agreed</p>',
        served: utf8.encode('<p>forged</p>'),
      )
      ..add(
        2,
        'Cut short',
        'html',
        'text/html',
        '<p>agreed</p>',
        served: utf8.encode('<p>'),
      );
    await app.start();
    for (final number in [1, 2]) {
      await app.open(number);
      expect(
        find.text('This artifact changed while it was loading'),
        findsOneWidget,
      );
      expect(app.web.reads('/${idOf(number)}/content'), hasLength(2));
      app.navigator.currentState!.pop();
      await app.settle();
    }
    expect(app.pages.opened, isEmpty);
    await app.stop();
  });

  testWidgets('signing out, switching account and turning the feature off '
      'each close an open artifact', (tester) async {
    final app = _App(tester);
    app.web.add(1, 'Signups', 'html', 'text/html', '<h1>Signups</h1>');
    await app.start();

    Future<void> closes(Future<void> Function() change) async {
      await app.open(1);
      expect(app.pages.open, hasLength(1));
      await change();
      await app.settle();
      expect(app.pages.open, isEmpty);
      expect(app.navigator.currentState!.canPop(), isFalse);
    }

    await closes(() async => app.session.signedInAs('user-2'));
    expect(app.session.enabled, isTrue);
    await closes(() async => app.session.signedInAs(null));
    expect(app.session.enabled, isFalse);
    app.session.signedInAs('user-1');
    await app.settle();
    await closes(() async {
      app.web.enabled = false;
      await tester.pump(app.session.recheckAfter);
    });
    expect(app.session.enabled, isFalse);

    app.session.inForeground(false);
    final asked = app.web.requests.length;
    await tester.pump(app.session.recheckAfter);
    expect(app.web.requests, hasLength(asked));
    app.web.enabled = true;
    app.session.inForeground(true);
    await app.settle();
    expect(app.session.enabled, isTrue);
    await app.stop();
  });

  testWidgets(
    'opening an artifact leaves other pages signed in, and its '
    'downloads go when access ends',
    (tester) async {
      final android = defaultTargetPlatform == TargetPlatform.android;
      final app = _App(tester);
      app.web.add(1, 'Signups', 'html', 'text/html', '<h1>Signups</h1>');
      await app.start();
      for (final account in ['user-2', null]) {
        await app.open(1);
        expect(app.pages.single.settings.incognito, !android);
        app.pages.cacheClears.clear();
        app.session.signedInAs(account);
        await app.settle();
        expect(app.pages.cacheClears, android ? [0] : isEmpty);
      }
      await app.stop();
    },
    variant: const TargetPlatformVariant({
      TargetPlatform.android,
      TargetPlatform.iOS,
    }),
  );

  test('a long run of spaces after a code fence reads quickly', () {
    final watch = Stopwatch()..start();
    final blocks = parseMessageMarkdown('```${' ' * 40000}!');
    expect(watch.elapsed, lessThan(const Duration(seconds: 1)));
    expect(blocks.single, isA<MessageParagraph>());

    for (final (line, language) in [
      ('```', null),
      ('  ````   dart \t', 'dart'),
      ('```c++\r', 'c++'),
    ]) {
      final fence = parseMessageMarkdown('$line\nbody\n````').single;
      expect(fence, isA<MessageCodeBlock>());
      if (fence case MessageCodeBlock(:final code, language: final read)) {
        expect((code, read), ('body', language));
      }
    }
    for (final line in ['``` two words', '```a`b', '``']) {
      expect(parseMessageMarkdown(line).single, isA<MessageParagraph>());
    }
  });

  testWidgets('a long Markdown artifact builds only what is on screen', (
    tester,
  ) async {
    final app = _App(tester);
    app.web.add(
      1,
      'Log',
      'markdown',
      'text/markdown',
      [
        '![chart](https://pictures.test/chart)',
        for (var i = 0; i < 5000; i++) 'Entry $i',
        '# The end',
      ].join('\n\n'),
    );
    var asked = 0;
    app.picture = (_) async {
      asked++;
      return http.Response('', 404);
    };
    await app.start();
    await app.open(1);
    final entries = find.byType(SelectableText, skipOffstage: false);
    await app.until(() => entries.evaluate().isNotEmpty);
    expect(find.text('Entry 0', findRichText: true), findsOneWidget);
    expect(entries.evaluate().length, lessThan(100));

    final position = tester
        .state<ScrollableState>(
          find
              .ancestor(
                of: entries.first,
                matching: find.byWidgetPredicate(
                  (widget) =>
                      widget is Scrollable &&
                      widget.axisDirection == AxisDirection.down,
                ),
              )
              .first,
        )
        .position;
    for (var i = 0; i < 20 && position.extentAfter > 0; i++) {
      position.jumpTo(position.maxScrollExtent);
      await tester.pump();
    }
    await app.settle();
    expect(find.text('The end', findRichText: true), findsOneWidget);
    expect(entries.evaluate().length, lessThan(100));
    position.jumpTo(0);
    await app.settle();
    expect(find.text('Entry 0', findRichText: true), findsOneWidget);
    expect(asked, 1);
    await app.stop();
  });

  testWidgets('Markdown that would hold up the app opens in the browser '
      'instead', (tester) async {
    final app = _App(tester);
    app.web
      ..add(1, 'Slow', 'markdown', 'text/markdown', '[](a' * 250000)
      ..add(
        2,
        'Links',
        'markdown',
        'text/markdown',
        '[a](https://b.test) ' * 1500,
      )
      ..add(
        3,
        'Formula',
        'markdown',
        'text/markdown',
        '\$\$\n${r'\frac{a}{b} ' * 900}\n\$\$',
      )
      ..add(4, 'Notes', 'markdown', 'text/markdown', '# Fine');
    await app.start();
    final tooLarge = find.text('Open in browser');
    for (final number in [1, 2, 3]) {
      await app.open(number);
      if (number == 1) {
        expect(find.byType(ArtifactLoading), findsOneWidget);
        await tester.pump(const Duration(seconds: 10));
      }
      await app.until(() => tooLarge.evaluate().isNotEmpty);
      expect(tooLarge, findsOneWidget);
      await tester.tap(tooLarge);
      expect(app.links, ['${app.web.origin}/share/artifacts/${idOf(number)}']);
      app.links.clear();
      await tester.tap(find.byTooltip('Close'));
      await app.settle();
    }
    await app.open(4);
    final fine = find.text('Fine', findRichText: true);
    await app.until(() => fine.evaluate().isNotEmpty);
    expect(fine, findsOneWidget);
    expect(app.reports, isEmpty);
    await app.stop();
  });

  testWidgets('pictures stop loading once their artifact is closed', (
    tester,
  ) async {
    final app = _App(tester);
    app.web.add(
      1,
      'Notes',
      'markdown',
      'text/markdown',
      '![chart](https://pictures.test/moved)',
    );
    final asked = <String>[];
    late Completer<http.Response> answer;
    app.picture = (request) {
      asked.add(request.url.path);
      return answer.future;
    };
    await app.start();
    for (final close in <Future<void> Function()>[
      () => tester.tap(find.byTooltip('Close')),
      () async => app.session.signedInAs('user-2'),
      () async {
        app.web.enabled = false;
        await tester.pump(app.session.recheckAfter);
      },
    ]) {
      asked.clear();
      answer = Completer();
      await app.open(1);
      expect(asked, ['/moved']);
      await close();
      await app.settle();
      answer.complete(
        http.Response('', 302, headers: {'location': '/next.png'}),
      );
      await app.settle();
      expect(asked, ['/moved']);
    }
    await app.stop();
  });

  test('a picture that arrives after its artifact closed is dropped', () async {
    final body = StreamController<List<int>>();
    final aborted = Completer<void>();
    final reader = ArtifactImages(
      appOrigin: 'https://app.example.test',
      client: MockClient.streaming((request, _) async {
        if (request case http.Abortable(:final abortTrigger?)) {
          unawaited(abortTrigger.then(aborted.complete));
        }
        return http.StreamedResponse(
          body.stream,
          200,
          headers: {'content-type': 'image/png'},
        );
      }),
    ).forArtifact();
    final dropped = expectLater(
      reader.read('https://pictures.test/dot'),
      throwsA(MessageImageFailure.unavailable),
    );
    await Future<void>.delayed(Duration.zero);
    reader.close();
    await aborted.future.timeout(const Duration(seconds: 1));
    body.add(plainPng(1, 1));
    await body.close();
    await dropped;
    await expectLater(
      reader.read('https://pictures.test/dot'),
      throwsA(MessageImageFailure.unavailable),
    );
  });

  testWidgets('the app follows the signed-in account', (tester) async {
    final web = _Web()..enabled = false;
    final temporary = Directory.systemTemp.createTempSync('artifacts-binding');
    addTearDown(() => temporary.deleteSync(recursive: true));
    final left = File('${temporary.path}/artifact-files/a/Layoffs.pdf')
      ..createSync(recursive: true);
    final closed = <(Object?, bool)>[];
    tester.binding.defaultBinaryMessenger
      ..setMockMethodCallHandler(
        const MethodChannel('plugins.flutter.io/path_provider'),
        (_) async => temporary.path,
      )
      ..setMockMethodCallHandler(
        const MethodChannel('com.unstoppabledomains.canopy/downloads'),
        (call) async {
          closed.add((call.arguments, left.existsSync()));
          return null;
        },
      );
    final auth = AuthViewModel(repository: _AuthRepository());
    addTearDown(auth.dispose);
    final navigator = GlobalKey<NavigatorState>();
    await tester.pumpWidget(
      MultiProvider(
        providers: [
          ChangeNotifierProvider<AuthViewModel>.value(value: auth),
          ArtifactsBinding(
            apiClient: ApiClient(
              baseUrl: web.origin,
              httpClient: MockClient(web.answer),
            ),
            appOrigin: web.origin,
            report: (_, _) {},
          ),
        ],
        child: MaterialApp(
          navigatorKey: navigator,
          home: Builder(
            builder: (context) => TextButton(
              onPressed: () => ArtifactsScope.maybeRead(context)?.openArtifact(
                context,
                (id: idOf(1), page: null, fragment: null),
              ),
              child: Text(
                ArtifactsScope.maybeOf(context) == null ? 'Off' : 'On',
              ),
            ),
          ),
        ),
      ),
    );
    await _until(tester, () => temporary.listSync().isEmpty);
    expect(web.requests, isEmpty);
    expect(closed.map((call) => '$call'), ['({path: ${left.path}}, true)']);
    expect(temporary.listSync(), isEmpty);

    await auth.signIn(email: 'user-1', password: '');
    await _settle(tester);
    expect(find.text('Off'), findsOneWidget);

    web.enabled = true;
    tester.binding
      ..handleAppLifecycleStateChanged(AppLifecycleState.paused)
      ..handleAppLifecycleStateChanged(AppLifecycleState.resumed);
    await _settle(tester);
    await tester.tap(find.text('On'));
    await _settle(tester);
    expect(navigator.currentState!.canPop(), isTrue);

    await auth.signIn(email: 'user-2', password: '');
    await _settle(tester);
    expect(navigator.currentState!.canPop(), isFalse);
    expect(find.text('On'), findsOneWidget);
    await auth.signOut();
    await _settle(tester);
    expect(find.text('Off'), findsOneWidget);
    await tester.pumpWidget(const SizedBox());
  });

  testWidgets('an artifact is called public only while its link works, and a '
      'taken down one opens its notice', (tester) async {
    final app = _App(tester);
    const team = {
      'shareScope': 'team',
      'owner': {'name': ' Design '},
      'public': {'enabled': true},
    };
    const takedown = {'reason': 'policy'};
    void add(int number, String title, Map<String, Object?> more) =>
        app.web.add(number, title, 'live', '', '', more: {...team, ...more});
    add(1, 'Working', {'publicSharingAllowed': true});
    add(2, 'Paused', {'publicSharingAllowed': false});
    add(3, 'Removed', {'publicSharingAllowed': true, 'takedown': takedown});
    app.web.pages['mine/'] = {'artifacts': <Object?>[], 'nextCursor': null};
    app.web.pages['sharedWithMe/'] = {
      'artifacts': app.web.artifacts.values.toList(),
      'nextCursor': null,
    };
    await app.start();
    await tester.tap(find.text('Shared with me'));
    await app.settle();
    Finder on(String title, String text) => find.descendant(
      of: find.widgetWithText(ArtifactCard, title),
      matching: find.text(text),
    );
    expect(on('Working', 'Live app · Public'), findsOneWidget);
    expect(on('Paused', 'Live app · Design'), findsOneWidget);
    expect(on('Removed', 'Live app · Design'), findsOneWidget);
    expect(
      on('Removed', 'Taken down · Updated 2h ago · by Design'),
      findsOneWidget,
    );
    await tester.tap(find.text('Removed'));
    await app.settle();
    expect(find.text('This artifact was taken down'), findsOneWidget);
    expect(find.textContaining('Design · Updated '), findsOneWidget);
    expect(app.links, isEmpty);
    await app.stop();
  });

  testWidgets('an artifact the person cannot open says so and shows nothing', (
    tester,
  ) async {
    final app = _App(tester);
    await app.start();
    await app.open(9);
    expect(find.text("You don't have access to this artifact"), findsOneWidget);
    expect(find.byTooltip('Share link'), findsNothing);
    expect(app.pages.opened, isEmpty);
    await app.stop();
  });

  testWidgets('a site moves between its own pages and shares its own link', (
    tester,
  ) async {
    final app = _App(tester);
    app.web.add(
      1,
      'Prototype',
      'site',
      'application/json',
      jsonEncode({
        'version': 1,
        'entry': 'index.html',
        'pages': [
          {'path': 'about/team.html', 'html': '<h1>Team</h1>'},
          {'path': 'caf\u00e9.html', 'html': '<h1>Menu</h1>'},
          {'path': 'copy.html', 'html': '<h1>Home</h1>'},
          {'path': 'index.html', 'html': '<h1>Home</h1>'},
        ],
      }),
    );
    await app.start();
    await app.open(1);
    Map<String, Object?> go(String href) => {'kind': 'navigate', 'href': href};

    expect(app.pages.single.html, '<h1>Home</h1>');
    await app.ask(go('about/team.html'), tap: false);
    expect(app.pages.single.html, '<h1>Home</h1>');
    await app.ask(go('about/team.html'));
    expect(app.pages.single.html, '<h1>Team</h1>');
    await app.ask(go('../index.html#end'));
    expect(app.pages.single.html, '<h1>Home</h1>');
    expect(app.pages.single.scrolls, ['end']);
    final home = app.pages.single;
    await app.ask(go('#start'));
    expect(app.pages.single, same(home));
    expect(home.scrolls, ['end', 'start']);
    await app.ask(go('copy.html#end'));
    expect(app.pages.single, isNot(same(home)));
    expect(app.pages.single.scrolls, ['end']);
    await app.ask(go('index.html'));
    for (final href in ['cafe%CC%81.html', 'CAF%C3%89.html']) {
      await app.ask(go(href));
      expect(app.pages.single.html, '<h1>Menu</h1>', reason: href);
      await app.ask(go('index.html'));
    }
    for (final href in ['%ff.html', 'a%2Fb.html', 'report.pdf', '//']) {
      await app.ask(go(href));
      expect(find.text('Page not found'), findsOneWidget, reason: href);
      await tester.tap(find.text('Go to the first page'));
      await app.settle();
      expect(app.pages.single.html, '<h1>Home</h1>');
    }
    await app.ask(go('missing.html'));
    expect(find.text('Page not found'), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('artifact-pages')));
    await app.settle();
    await tester.tap(find.text('about/team.html').last);
    await app.settle();
    expect(app.pages.single.html, '<h1>Team</h1>');

    await tester.tap(find.byTooltip('Share link'));
    expect(app.sharer.shared, ['${app.web.origin}/share/artifacts/${idOf(1)}']);
    expect(app.links, isEmpty);
    await app.stop();
  });

  testWidgets('an artifact link in a chat opens in the app only while the '
      'feature is on', (tester) async {
    final app = _App(tester);
    final origin = app.web.origin;
    app.web.add(
      1,
      'Checklist',
      'markdown',
      'text/markdown',
      '# Launch checklist',
    );
    app.web.add(
      2,
      'Handbook',
      'site',
      'application/json',
      jsonEncode({
        'version': 1,
        'entry': 'index.html',
        'pages': [
          {'path': 'gu\u00edde.html', 'html': '<h1>Guide</h1>'},
          {'path': 'index.html', 'html': '<h1>Home</h1>'},
        ],
      }),
    );
    await app.start(
      home: Scaffold(
        body: MessageMarkdown(
          text:
              '[ours]($origin/share/artifacts/${idOf(1)})\n\n'
              '[section]($origin/share/artifacts/${idOf(2)}'
              '/gui%CC%81de.html#set%20up)\n\n'
              '[broken]($origin/share/artifacts/${idOf(2)}/%FF)\n\n'
              '[theirs](https://example.com/share/artifacts/${idOf(1)})',
        ),
      ),
    );
    Finder link(String text) => find.textContaining(text, findRichText: true);

    for (final elsewhere in ['theirs', 'broken']) {
      await tester.tapOnText(find.textRange.ofSubstring(elsewhere));
      await app.settle();
      expect(app.navigator.currentState!.canPop(), isFalse);
    }
    expect(app.reports, ["FormatException: An app link couldn't be decoded"]);

    await tester.tapOnText(find.textRange.ofSubstring('ours'));
    await app.settle();
    expect(app.navigator.currentState!.canPop(), isTrue);
    expect(link('Launch checklist'), findsOneWidget);
    expect(app.pages.opened, isEmpty);
    app.navigator.currentState!.pop();
    await app.settle();

    await tester.tapOnText(find.textRange.ofSubstring('section'));
    await app.settle();
    expect(app.pages.single.html, '<h1>Guide</h1>');
    expect(app.pages.single.scrolls, ['set up']);
    expect(find.text('gu\u00edde.html'), findsOneWidget);
    app.navigator.currentState!.pop();
    await app.settle();

    app.web.enabled = false;
    await tester.runAsync(app.session.check);
    await app.settle();
    await tester.tapOnText(find.textRange.ofSubstring('ours'));
    await app.settle();
    expect(app.navigator.currentState!.canPop(), isFalse);
    await app.stop();
  });

  testWidgets('the list and viewer fit a phone at the largest text', (
    tester,
  ) async {
    final app = _App(tester);
    app.web.add(1, 'Signups by month', 'html', 'text/html', 'x');
    app.web.pages['mine/'] = {
      'artifacts': app.web.artifacts.values.toList(),
      'nextCursor': null,
    };
    await app.start(textScale: 3);
    expect(tester.takeException(), isNull);
    await tester.tap(find.text('Signups by month'));
    await app.settle();
    expect(app.pages.open, hasLength(1));
    expect(tester.takeException(), isNull);
    await app.stop();
  });

  testWidgets('a refresh that fails while a page loads leaves paging usable', (
    tester,
  ) async {
    final app = _App(tester);
    for (var i = 1; i <= 21; i++) {
      app.web.add(i, 'Report $i', 'html', 'text/html', 'x');
    }
    final all = app.web.artifacts.values.toList();
    app.web.pages['mine/'] = {
      'artifacts': all.take(20).toList(),
      'nextCursor': 'page-2',
    };
    app.web.pages['mine/page-2'] = {
      'artifacts': all.skip(20).toList(),
      'nextCursor': null,
    };
    await app.start();
    final held = app.web.held = Completer<void>();
    await tester.drag(find.byType(CustomScrollView), const Offset(0, -8000));
    await app.settle();
    expect(app.web.requests.last.url.queryParameters['cursor'], 'page-2');
    app.web
      ..held = null
      ..offline = true;
    unawaited(
      tester
          .widget<RefreshIndicator>(find.byType(RefreshIndicator))
          .onRefresh(),
    );
    await app.settle();
    held.complete();
    await app.settle();

    app.web.offline = false;
    await tester.drag(find.byType(CustomScrollView), const Offset(0, -8000));
    await app.settle();
    await tester.tap(find.text("Couldn't load more. Try again"));
    await app.settle();
    await tester.drag(find.byType(CustomScrollView), const Offset(0, -8000));
    await app.settle();
    expect(find.text('Report 21'), findsOneWidget);
    await app.stop();
  });

  testWidgets(
    'a refusal to load more ends the session while a refresh is still '
    'waiting',
    (tester) async {
      final app = _App(tester);
      for (var i = 1; i <= 20; i++) {
        app.web.add(i, 'Report $i', 'html', 'text/html', 'x');
      }
      app.web.pages['mine/'] = {
        'artifacts': app.web.artifacts.values.toList(),
        'nextCursor': 'page-2',
      };
      await app.start();
      final more = app.web.held = Completer<void>();
      await tester.drag(find.byType(CustomScrollView), const Offset(0, -8000));
      await app.settle();
      expect(app.web.requests.last.url.queryParameters['cursor'], 'page-2');
      final refresh = app.web.held = Completer<void>();
      unawaited(
        tester
            .widget<RefreshIndicator>(find.byType(RefreshIndicator))
            .onRefresh(),
      );
      await app.settle();
      expect(app.web.requests.last.url.queryParameters['cursor'], isNull);
      expect(app.session.enabled, isTrue);

      app.web.refused = _root;
      more.complete();
      await app.settle();
      expect(app.session.enabled, isFalse);
      refresh.complete();
      await app.settle();
      await app.stop();
    },
  );

  testWidgets('a page that fails after a refresh replaced it is ignored', (
    tester,
  ) async {
    final app = _App(tester);
    for (var i = 1; i <= 41; i++) {
      app.web.add(i, 'Report $i', 'html', 'text/html', 'x');
    }
    final all = app.web.artifacts.values.toList();
    app.web.pages['mine/'] = {
      'artifacts': all.take(20).toList(),
      'nextCursor': 'page-2',
    };
    app.web.pages['mine/page-2'] = {
      'artifacts': all.skip(20).take(20).toList(),
      'nextCursor': 'page-3',
    };
    app.web.pages['mine/page-3'] = {
      'artifacts': [all.last],
      'nextCursor': null,
    };
    await app.start();
    final late = app.web.held = Completer<void>();
    await tester.drag(find.byType(CustomScrollView), const Offset(0, -8000));
    await app.settle();
    app.web.held = null;
    await tester
        .widget<RefreshIndicator>(find.byType(RefreshIndicator))
        .onRefresh();
    await app.settle();
    app.web.offline = true;
    late.complete();
    await app.settle();
    app.web.offline = false;
    for (var i = 0; i < 2; i++) {
      await tester.drag(find.byType(CustomScrollView), const Offset(0, -8000));
      await app.settle();
    }
    expect(find.text("Couldn't load more. Try again"), findsNothing);
    expect(find.text('Report 41'), findsOneWidget);
    await app.stop();
  });

  testWidgets('pages with little or nothing on them lead to the next one', (
    tester,
  ) async {
    final app = _App(tester);
    app.web
      ..add(1, 'Report 1', 'html', 'text/html', 'x')
      ..add(2, 'Report 2', 'html', 'text/html', 'x');
    final [first, second] = app.web.artifacts.values.toList();
    for (final (cursor, artifacts, next) in [
      ('', <Object>[], 'page-2'),
      ('page-2', <Object>[first], 'page-3'),
      ('page-3', <Object>[], 'page-4'),
      ('page-4', <Object>[second], null),
    ]) {
      app.web.pages['mine/$cursor'] = {
        'artifacts': artifacts,
        'nextCursor': next,
      };
    }
    app.web.failsAt = 'page-2';
    await app.start();
    expect(find.text('No artifacts yet'), findsNothing);
    app.web.failsAt = null;
    await tester.tap(find.text("Couldn't load more. Try again"));
    await app.settle();
    expect(find.text('Report 1'), findsOneWidget);
    expect(find.text('Report 2'), findsOneWidget);
    expect(find.text('Loading more…'), findsNothing);
    await app.stop();
  });

  testWidgets('a screen reader can switch between the lists', (tester) async {
    final app = _App(tester);
    await app.start();
    final semantics = tester.ensureSemantics();
    tester.semantics.tap(find.semantics.byLabel('Shared with me'));
    await app.settle();
    expect(find.text('Nothing is shared with you yet'), findsOneWidget);
    semantics.dispose();
    await app.stop();
  });

  testWidgets('a PDF opens from a temporary copy that goes with its viewer', (
    tester,
  ) async {
    final app = _App(tester);
    app.web.add(1, 'Board: Q4/plan', 'pdf', 'application/pdf', '%PDF-1.7');
    await app.start();

    Future<File> openPdf(String action) async {
      final before = app.phone.opened.length;
      await app.open(1);
      await tester.tap(find.text(action));
      await app.until(() => app.phone.opened.length > before);
      return app.phone.opened.last;
    }

    final left = await openPdf('Open PDF');
    expect(left.path, endsWith('/Board Q4 plan.pdf'));
    expect(left.readAsStringSync(), '%PDF-1.7');
    expect(app.phone.closed, isEmpty);
    app.navigator.currentState!.pop();
    await app.until(() => !left.existsSync());
    expect(left.existsSync(), isFalse);
    expect(app.phone.closed, [left.path]);

    final open = await openPdf('Open PDF');
    expect(open.existsSync(), isTrue);
    expect(open.path, isNot(left.path));
    app.session.signedInAs('user-2');
    await app.until(() => !open.existsSync());
    expect(open.existsSync(), isFalse);
    expect(app.phone.closed, [left.path, open.path]);

    final covering = await openPdf('Open PDF');
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.paused);
    app.session.inForeground(false);
    app.web.enabled = false;
    await tester.pump(app.session.recheckAfter);
    await app.until(() => !covering.existsSync());
    expect(app.session.enabled, isFalse);
    expect(app.phone.closed.last, covering.path);
    expect(covering.existsSync(), isFalse);
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
    app.web.enabled = true;
    app.session.inForeground(true);
    await app.settle();

    app.phone.opensPdfs = false;
    final refused = await openPdf('Open PDF');
    await app.until(() => !refused.existsSync());
    expect(find.text('No app on this phone opens PDFs.'), findsOneWidget);
    expect(refused.existsSync(), isFalse);
    await tester.tap(find.text('Open in browser'));
    expect(app.links, ['${app.web.origin}/share/artifacts/${idOf(1)}']);
    await app.stop();
    await app.until(() => app.temporary.listSync().isEmpty);
    expect(app.temporary.listSync(), isEmpty);
    expect(app.reports, isEmpty);
  });

  testWidgets('a PDF that fails to open is reported without its title', (
    tester,
  ) async {
    final app = _App(tester);
    app.web.add(1, 'Layoffs', 'pdf', 'application/pdf', '%PDF-1.7');
    app.phone.failure = PlatformException(
      code: 'OPEN_FAILED',
      message: '/cache/artifact-files/Layoffs.pdf',
    );
    await app.start();
    await app.open(1);
    final failed = find.text("Couldn't open this PDF.");
    await tester.tap(find.text('Open PDF'));
    await app.until(() => failed.evaluate().isNotEmpty);
    expect(failed, findsOneWidget);
    app.temporary.deleteSync(recursive: true);
    app.temporary.createSync();
    File('${app.temporary.path}/artifact-files').writeAsStringSync('');
    await tester.tap(find.text('Try again'));
    await app.until(() => app.reports.length > 1);
    expect(app.reports, hasLength(greaterThanOrEqualTo(2)));
    expect(app.reports.first, 'ArtifactFileException(open, OPEN_FAILED)');
    expect(app.reports.join(), isNot(contains('Layoffs')));

    app.phone.failure = null;
    app.hasTemporaryDirectory = false;
    File('${app.temporary.path}/artifact-files').deleteSync();
    await tester.tap(find.text('Try again'));
    await app.until(() => app.reports.last.contains('find'));
    expect(failed, findsOneWidget);
    expect(app.phone.opened, hasLength(1));
    expect(
      app.reports.last,
      'ArtifactFileException(find, MissingPlatformDirectoryException)',
    );
    app.hasTemporaryDirectory = true;
    await tester.tap(find.text('Try again'));
    await app.until(() => app.phone.opened.length > 1);
    expect(app.phone.opened, hasLength(2));
    await app.stop();
  });

  test('a PDF open that was replaced leaves the newer one alone', () async {
    final temporary = Directory.systemTemp.createTempSync('artifact-opens');
    addTearDown(() => temporary.deleteSync(recursive: true));
    final phone = _Phone();
    final written = Completer<Directory>();
    var asked = 0;
    final files = ArtifactFiles(
      platform: phone,
      temporaryDirectory: () async => ++asked == 2 ? written.future : temporary,
      report: (error, _) => fail('$error'),
    );
    Future<OpenedArtifactFile> open(String name) => files.open(
      owner: name,
      name: name,
      mimeType: 'application/pdf',
      bytes: utf8.encode(name),
    );

    final older = open('older.pdf');
    while (asked < 2) {
      await Future<void>.delayed(Duration.zero);
    }
    expect(await open('newer.pdf'), OpenedArtifactFile.opened);
    written.complete(temporary);
    await older;
    await files.close('older.pdf');
    expect(phone.closed, isEmpty);
    expect(files.isOpen, isTrue);
    expect(phone.opened.single.readAsStringSync(), 'newer.pdf');
    expect(phone.opened.single.parent.parent.listSync(), hasLength(1));

    await files.close('newer.pdf');
    expect(phone.closed, [phone.opened.single.path]);
    expect(phone.opened.single.existsSync(), isFalse);
  });

  test('a PDF is never written once its cleanup has run', () async {
    final temporary = Directory.systemTemp.createTempSync('artifact-writes');
    addTearDown(() => temporary.deleteSync(recursive: true));
    final phone = _Phone();
    final found = Completer<Directory>();
    final disk = _SlowDisk();
    var asked = 0;
    final files = ArtifactFiles(
      platform: phone,
      temporaryDirectory: () async => ++asked == 2 ? found.future : temporary,
      report: (error, _) => fail('$error'),
    );
    Future<OpenedArtifactFile> open() => files.open(
      owner: 'viewer',
      name: 'board.pdf',
      mimeType: 'application/pdf',
      bytes: utf8.encode('%PDF-1.7'),
    );
    Future<void> until(bool Function() ready) async {
      while (!ready()) {
        await Future<void>.delayed(const Duration(milliseconds: 1));
      }
    }

    await IOOverrides.runWithIOOverrides(() async {
      final waiting = open();
      await until(() => asked == 2);
      await files.clear();
      found.complete(temporary);
      expect(await waiting, OpenedArtifactFile.failed);
      expect(disk.writes, 0);
      expect(temporary.listSync(), isEmpty);

      final writing = open();
      await until(() => disk.writes == 1);
      var cleared = false;
      final clearing = files.clear().whenComplete(() => cleared = true);
      await Future<void>.delayed(const Duration(milliseconds: 50));
      expect(cleared, isFalse);
      disk.ready.complete();
      await clearing;
      expect(temporary.listSync(), isEmpty);
      expect(await writing, OpenedArtifactFile.failed);
      expect(temporary.listSync(), isEmpty);
    }, disk);
    expect(phone.opened, isEmpty);
    expect(files.isOpen, isFalse);
  });

  test('pictures in an artifact stay within what a phone can hold', () async {
    final photo = plainPng(4000, 6000);
    final served = <String, List<int>>{
      '/photo': photo,
      '/huge': plainPng(6000, 6000),
      '/dot': plainPng(1, 1),
      '/not-a-picture': Uint8List(9 * 1024 * 1024),
    };
    final images = ArtifactImages(
      appOrigin: 'https://app.example.test',
      client: MockClient(
        (request) async => http.Response.bytes(
          served[request.url.path]!,
          200,
          headers: {'content-type': 'image/png'},
        ),
      ),
    );
    Future<Object> read(MessageImageResolver load, String path) => load(
      'https://pictures.test$path',
    ).then<Object>((bytes) => bytes.length, onError: (Object error) => error);

    final pixels = images.forArtifact().read;
    expect(await read(pixels, '/huge'), MessageImageFailure.tooLarge);
    expect(await read(pixels, '/photo'), photo.length);
    expect(await read(pixels, '/photo'), photo.length);
    expect(await read(pixels, '/photo'), MessageImageFailure.tooLarge);
    expect(await read(images.forArtifact().read, '/photo'), photo.length);

    final count = images.forArtifact().read;
    for (var i = 0; i < ArtifactImages.maxPerArtifact; i++) {
      expect(await read(count, '/dot'), isA<int>());
    }
    expect(await read(count, '/dot'), MessageImageFailure.tooLarge);

    final bytes = images.forArtifact().read;
    for (var i = 0; i < 4; i++) {
      expect(
        await read(bytes, '/not-a-picture'),
        MessageImageFailure.unsupported,
      );
    }
    expect(await read(bytes, '/not-a-picture'), MessageImageFailure.tooLarge);
  });

  testWidgets('a picture too large to draw opens in the browser instead', (
    tester,
  ) async {
    final app = _App(tester);
    final (small, large) = (plainPng(40, 40), plainPng(9000, 9000));
    final broken = utf8.encode('not a picture');
    for (final (number, bytes) in [(1, small), (2, large), (3, broken)]) {
      app.web.add(
        number,
        'Poster',
        'image',
        'image/png',
        '',
        served: bytes,
        more: {
          'latestRevision': {
            'sha256': '${sha256.convert(bytes)}',
            'byteLength': bytes.length,
            'mediaType': 'image/png',
          },
        },
      );
    }
    await app.start();
    await app.open(1);
    expect(find.byType(Image), findsOneWidget);
    app.navigator.currentState!.pop();
    await app.settle();
    await app.open(2);
    expect(find.byType(Image), findsNothing);
    expect(find.text('Open in browser'), findsOneWidget);
    expect(app.reports, isEmpty);
    app.navigator.currentState!.pop();
    await app.settle();
    await app.open(3);
    expect(find.text("Couldn't show this image"), findsOneWidget);
    expect(app.reports, hasLength(1));
    await app.stop();
  });

  test('a PDF name fits the phone whatever its script', () {
    for (final (title, name) in [
      ('Board: Q4/plan.pdf', 'Board Q4 plan.pdf'),
      ('..', 'Artifact.pdf'),
      ('\u8a08' * 200, '${'\u8a08' * 40}.pdf'),
      (
        '\u{1f469}\u200d\u{1f680}' * 80,
        '${'\u{1f469}\u200d\u{1f680}' * 10}.pdf',
      ),
    ]) {
      expect(artifactPdfName(title), name);
      expect(utf8.encode(name).length, lessThanOrEqualTo(255));
    }
  });

  testWidgets('a picture that is refused, moved or late stops loading', (
    tester,
  ) async {
    final cancelled = <String>[];
    final aborted = <String>[];
    final images = ArtifactImages(
      appOrigin: 'https://app.example.test',
      client: MockClient.streaming((request, _) async {
        final path = request.url.path;
        if (request case http.Abortable(:final abortTrigger?)) {
          unawaited(abortTrigger.then((_) => aborted.add(path)));
        }
        if (path == '/late') return Completer<http.StreamedResponse>().future;
        final body = StreamController<List<int>>(
          onCancel: () => cancelled.add(path),
        )..add([1, 2, 3]);
        return http.StreamedResponse(
          body.stream,
          switch (path) {
            '/moved' => 302,
            '/gone' => 404,
            _ => 200,
          },
          headers: {
            'content-type': 'text/html',
            if (path == '/moved') 'location': '/page',
          },
        );
      }),
    );
    Future<void> fails(String path, MessageImageFailure failure) => expectLater(
      images.forArtifact().read('https://pictures.test$path'),
      throwsA(failure),
    );
    for (final host in ['app.example.test', 'CDN.example.test.']) {
      expect(images.allowed('https://$host/a.png'), isNull, reason: host);
    }
    await tester.runAsync(() async {
      await fails('/moved', MessageImageFailure.unsupported);
      await fails('/gone', MessageImageFailure.notFound);
    });
    expect(cancelled, ['/moved', '/page', '/gone']);
    expect(aborted, isEmpty);

    final late = fails('/late', MessageImageFailure.unavailable);
    await tester.pump(const Duration(seconds: 20));
    await late;
    expect(aborted, ['/late']);
  });

  testWidgets('a phone whose web view cannot shut WebRTC off in every frame, '
      'or end a stuck page, runs no artifact', (tester) async {
    final app = _App(tester);
    app.web.add(1, 'Signups', 'html', 'text/html', '<h1>Signups</h1>');
    await app.start();
    Future<void> refused() async {
      await app.open(1);
      expect(app.pages.opened, isEmpty);
      expect(
        find.text('Update Android or Android System WebView to see this.'),
        findsOneWidget,
      );
      await tester.tap(find.byTooltip('Close'));
      await app.settle();
    }

    for (final feature in [
      WebViewFeature.DOCUMENT_START_SCRIPT,
      WebViewFeature.WEB_VIEW_RENDERER_TERMINATE,
    ]) {
      app.pages.missing.add(feature);
      await refused();
      app.pages.missing.clear();
    }
    app.pages.multiProcess = false;
    await refused();
    app.pages.multiProcess = true;

    app.pages.missing.add(WebViewFeature.PROXY_OVERRIDE);
    final visual = _Visual('<h1>Runs</h1>');
    unawaited(
      app.navigator.currentState!.push(
        ChatVisualViewer.route(visual.visual, visual),
      ),
    );
    await app.settle();
    expect(app.pages.opened, isEmpty);
    expect(
      find.text('Update Android or Android System WebView to see this.'),
      findsOneWidget,
    );
    await tester.tap(find.byTooltip('Close'));
    await app.settle();
    await app.open(1);
    expect(app.pages.single.html, '<h1>Signups</h1>');
    expect(app.pages.routed, isEmpty);
    await app.stop();
  });

  testWidgets('Artifacts arriving after launch leaves the open chat alone', (
    tester,
  ) async {
    const chat = TextField();
    Widget stack({required bool artifacts}) => MaterialApp(
      home: Scaffold(
        body: HomeTabStack(
          tabs: homeTabsForShellMode(
            AuthenticatedShellMode.organization,
            artifacts: artifacts,
          ),
          selected: HomeTab.chat,
          contentFor: (tab) => tab == HomeTab.chat
              ? const Text('Home')
              : const SizedBox.shrink(),
          recentChat: chat,
        ),
      ),
    );
    await tester.pumpWidget(stack(artifacts: false));
    await tester.enterText(find.byType(TextField), 'half a thought');
    final focus = FocusManager.instance.primaryFocus;
    for (final artifacts in [true, false]) {
      await tester.pumpWidget(stack(artifacts: artifacts));
      expect(find.text('half a thought'), findsOneWidget);
      expect(FocusManager.instance.primaryFocus, same(focus));
    }
  });

  test('Artifacts is a destination for every account and no guest', () {
    for (final mode in AuthenticatedShellMode.values) {
      expect(homeTabsForShellMode(mode), isNot(contains(HomeTab.artifacts)));
      expect(
        homeTabsForShellMode(mode, artifacts: true).contains(HomeTab.artifacts),
        mode != AuthenticatedShellMode.guest,
      );
    }
  });

  testWidgets('the shell lists Artifacts only while the feature is on', (
    tester,
  ) async {
    final app = _App(tester);
    await app.start();
    bool listed() => homeTabsOf(
      app.navigator.currentContext!,
      AuthenticatedShellMode.organization,
    ).contains(HomeTab.artifacts);
    expect(listed(), isTrue);
    app.web.enabled = false;
    await tester.pump(app.session.recheckAfter);
    await app.settle();
    expect(listed(), isFalse);
    await app.stop();
  });
}

final class _Visual implements ChatVisualSource, ChatVisualRead {
  _Visual(this.html);

  final String html;

  late final visual = ChatVisual(
    projectId: 'project',
    worktreeId: 'worktree',
    chatId: 'chat',
    messageId: 'message',
    toolUseId: 'tool',
    visualId: 'visual',
    title: 'Weekly runs',
    byteLength: html.length,
    sha256: 'a' * 64,
    maxHeight: 400,
  );

  @override
  ChatVisualRead read(ChatVisual visual) => this;

  @override
  Future<String?> get document async => html;

  @override
  void cancel() {}
}

final class _NoFiles implements FileViewerSource {
  @override
  dynamic noSuchMethod(Invocation invocation) => throw StateError('No files');
}
