import 'dart:async';
import 'dart:convert';

import 'package:computer_connect_core/computer_connect_core.dart'
    show
        BotColorView,
        BotGlyphView,
        BotGlyphView_ImageUrl,
        BotIdentityView,
        CustomBotView,
        VoiceCapabilitiesView,
        VoiceEventView,
        VoiceStartView;
import 'package:crypto/crypto.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:mobile/core/design-system/bot/bot_glyph.dart';
import 'package:mobile/core/design-system/bot/bot_picture.dart';
import 'package:mobile/device_link/desktop/ipc.dart';
import 'package:mobile/services/voice_call_platform.dart';
import 'package:mobile/ui/core/artifacts/artifact_link.dart';
import 'package:mobile/ui/core/artifacts/artifact_web_view.dart';
import 'package:mobile/ui/core/artifacts/artifacts_scope.dart';
import 'package:mobile/ui/core/chat/visuals/chat_visual_row.dart';
import 'package:mobile/ui/core/navigation/home_orchestrator_destination.dart';
import 'package:mobile/ui/core/navigation/home_recent_chats.dart';
import 'package:mobile/ui/core/orchestrator_glyph.dart';
import 'package:mobile/ui/core/theme.dart';
import 'package:mobile/ui/features/device_link/chats_screen.dart';
import 'package:mobile/ui/features/device_link/chats_view_model.dart';
import 'package:mobile/ui/features/device_link/computer_connect/account_model.dart';
import 'package:mobile/ui/features/device_link/computer_connect/home_bot_strip.dart';
import 'package:mobile/ui/features/device_link/computer_connect/voice_call/voice_greetings.dart';
import 'package:mobile/ui/features/device_link/computer_connect/voice_call/voice_mode_bar.dart';
import 'package:mobile/ui/features/device_link/computer_connect/voice_call/voice_mode_focal.dart';
import 'package:mobile/ui/features/device_link/computer_connect/voice_call/voice_mode_state.dart';
import 'package:mobile/ui/features/device_link/computer_connect/voice_call/voice_mode_view.dart';
import 'package:mobile/ui/features/home/home_tab.dart';
import 'package:mobile/ui/features/home/views/widgets/home_navigation_rail.dart';
import 'package:mobile/ui/features/home/views/widgets/home_tab_stack.dart';
import 'package:provider/provider.dart';

import '../support/device_chat_harness.dart';
import '../support/fake_artifact_page.dart';
import '../support/fake_attachment_picker.dart';
import '../support/fake_desktop_computer.dart';
import '../support/fake_voice_call.dart';
import '../support/plain_png.dart';
import '../support/rust_test_computer.dart';

void main() {
  group('Voice mode call', () {
    const callId = 'call-1-0123456789abcdef';
    const ready = VoiceEventView.greetingReady(callId: callId);

    Set<String> plain(List<String> parts) => {
      for (final part in parts)
        for (final line in voiceGreetingCatalog[part]!) line.plain,
    };

    test('greets with an authored line for the time, a safe name and a '
        'recent call', () {
      expect(voiceGreetingCatalog.values.expand((l) => l), hasLength(60));
      for (final (hour, part) in const [
        (4, 'lateNight'),
        (5, 'morning'),
        (11, 'morning'),
        (12, 'afternoon'),
        (16, 'afternoon'),
        (17, 'evening'),
        (21, 'evening'),
        (22, 'lateNight'),
      ]) {
        final at = DateTime(2026, 12, 16, hour, 59);
        String? previous;
        for (var answered = 1; answered < 30; answered++) {
          if (answered % 3 == 0) continue;
          final line = selectVoiceGreeting(
            localNow: at,
            answered: answered,
            returning: false,
            firstName: 'Aaron',
          );
          expect(plain([part, 'neutral']), contains(line), reason: '$hour');
          expect(line, isNot(previous));
          previous = line;
        }
      }
      final named = selectVoiceGreeting(
        localNow: DateTime(2026, 12, 16, 9),
        answered: 3,
        returning: false,
        firstName: 'Aaron',
      );
      expect(named, contains('Aaron'));
      expect(named, isNot(contains('{name}')));
      for (final (name, first) in const [
        ('Aaron Quirk', 'Aaron'),
        ('José García', 'José'),
        ('Aaron', null),
        ('山田 太郎', null),
        ('aaron@example.com', null),
        ('dev_user 42', null),
      ]) {
        expect(voiceGreetingFirstName(name, guest: false), first);
      }
      expect(voiceGreetingFirstName('Aaron Quirk', guest: true), isNull);
      final memory = VoiceGreetingMemory();
      final ended = DateTime(2026, 12, 16, 10).millisecondsSinceEpoch;
      memory.ended(chatKey: 'a', nowMs: ended);
      expect(
        plain(['returning']),
        contains(memory.choose(chatKey: 'a', nowMs: ended + 19 * 60000)),
      );
      for (final (chat, later) in const [('a', 21), ('b', 1)]) {
        expect(
          plain(['returning']),
          isNot(
            contains(
              memory.choose(chatKey: chat, nowMs: ended + later * 60000),
            ),
          ),
        );
      }
    });

    test('rings until its media and the held greeting are both ready, in '
        'either order, then answers once', () async {
      for (final greetingFirst in [false, true]) {
        final h = voiceCallHarness();
        if (greetingFirst) h.s.startGate = Completer();
        final start = h.c.start();
        expect(h.c.state.phase, VoiceModePhase.preparing);
        if (greetingFirst) {
          await settleVoice();
          await settleVoice();
          h.s.events_.add(ready);
          await settleVoice();
          expect(h.c.state.phase, VoiceModePhase.calling);
          h.s.startGate!.complete(
            const VoiceStartView(answerSdp: 'v=0', expiresAt: 0),
          );
        }
        await start;
        await settleVoice();
        if (!greetingFirst) {
          expect(h.c.state.phase, VoiceModePhase.calling);
          expect(h.c.state.startedAt, isNull);
          expect(h.s.log, isNot(contains('control:begin')));
          h.s.events_.add(
            const VoiceEventView.state(callId: callId, state: 'listening'),
          );
          await settleVoice();
          expect(h.c.state.phase, VoiceModePhase.calling);
          expect(h.p.log, isNot(contains('ring-stop')));
          h.s.events_.add(ready);
          await settleVoice();
        }
        expect(h.p.log.where((e) => e == 'ring'), hasLength(1));
        expect(h.s.greetingSent, contains('Aaron'));
        expect(h.c.state.phase, VoiceModePhase.speaking);
        expect(h.c.state.startedAt, isNotNull);
        final log = h.p.log;
        expect(log.indexOf('mic:false'), lessThan(log.indexOf('ring-stop')));
        expect(log.indexOf('ring-stop'), lessThan(log.indexOf('mic:true')));
        expect(log, isNot(contains('cue')));
        h.s.events_.add(ready);
        await settleVoice();
        expect(h.s.log.where((e) => e == 'control:begin'), hasLength(1));
        await h.c.end();
      }
    });

    test('any end stops the ring; a late ready, a second tap or a reconnect '
        'never greets', () async {
      final preparing = voiceCallHarness();
      preparing.s.capsGate = Completer();
      unawaited(preparing.c.start());
      unawaited(preparing.c.start());
      await settleVoice();
      await preparing.c.end();
      preparing.s.capsGate!.complete(
        const VoiceCapabilitiesView(
          available: true,
          modelOnComputer: true,
          iceServers: [],
          relayOnly: false,
          answerOnReady: true,
        ),
      );
      await settleVoice();
      expect(preparing.s.log, ['capabilities']);
      expect(preparing.p.log, isNot(contains('ring')));

      final ringing = voiceCallHarness();
      await ringing.c.start();
      await ringing.c.end();
      expect(ringing.p.log, containsAllInOrder(['ring', 'ring-stop', 'end']));
      expect(ringing.s.log, contains('hangup'));
      ringing.s.events_.add(ready);
      await settleVoice();
      expect(ringing.s.log, isNot(contains('control:begin')));
      expect(ringing.c.state.phase, VoiceModePhase.idle);

      final answered = voiceCallHarness();
      await answered.c.start();
      final first = answered.s.greetingSent;
      answered.s.events_.add(ready);
      await settleVoice();
      for (final state in ['connecting', 'listening']) {
        answered.s.events_.add(
          VoiceEventView.state(callId: callId, state: state),
        );
      }
      await settleVoice();
      expect(answered.p.log.where((e) => e == 'ring'), hasLength(1));
      expect(answered.s.log.where((e) => e == 'control:begin'), hasLength(1));
      await answered.c.end();
      await answered.c.start();
      expect(answered.s.greetingSent, isNot(first));
      await answered.c.end();
    });

    test('gives up after ringing for 45 seconds, and ends when the computer '
        'refuses to begin', () async {
      final unanswered = voiceCallHarness();
      await unanswered.c.start();
      unanswered.t.advance(const Duration(seconds: 44));
      expect(unanswered.c.state.phase, VoiceModePhase.calling);
      unanswered.t.advance(const Duration(seconds: 1));
      await settleVoice();
      expect(unanswered.c.state.issue?.code, 'connect_timeout');
      expect(unanswered.p.log, contains('ring-stop'));
      expect(unanswered.s.log, contains('hangup'));

      final refused = voiceCallHarness();
      refused.s.refuseBegin = true;
      await refused.c.start();
      refused.s.events_.add(ready);
      await settleVoice();
      await settleVoice();
      expect(refused.c.state.phase, VoiceModePhase.idle);
      expect(refused.c.state.issue?.code, 'media_failed');
    });

    test('answers an older computer on its first live state, sending no '
        'greeting', () async {
      final h = voiceCallHarness(answerOnReady: false);
      await h.c.start();
      expect(h.s.greetingSent, isNull);
      expect(h.c.state.phase, VoiceModePhase.calling);
      h.s.events_.add(
        const VoiceEventView.state(callId: callId, state: 'speaking'),
      );
      await settleVoice();
      expect(h.c.state.phase, VoiceModePhase.speaking);
      expect(h.c.state.startedAt, isNotNull);
      expect(h.p.log, containsAllInOrder(['ring', 'ring-stop', 'mic:true']));
      expect(h.s.log, isNot(contains('control:begin')));
      await h.c.end();
    });

    testWidgets('shows an outgoing call at phone width, then the answered '
        'call with the focal in place', (tester) async {
      tester.view.physicalSize = const Size(390 * 3, 844 * 3);
      tester.view.devicePixelRatio = 3;
      addTearDown(tester.view.reset);
      final h = voiceCallHarness();
      await tester.runAsync(h.c.start);
      await tester.pumpWidget(
        MaterialApp(
          theme: AppTheme.light,
          home: Scaffold(
            body: Column(
              children: [
                Expanded(
                  child: VoiceModeView(
                    controller: h.c,
                    title: 'Fix the flaky test',
                    agentName: 'Orchestrator',
                    identity: const VoiceModeIdentity(
                      bot: BotIdentityView(
                        botId: 'app-advisor',
                        name: 'Orchestrator',
                        glyph: BotGlyphView.default_(),
                      ),
                      projectId: 'app-advisor',
                      size: 132,
                    ),
                    onMinimize: () {},
                  ),
                ),
                VoiceModeBar(
                  controller: h.c,
                  identity: const SizedBox.square(dimension: 24),
                  agentName: 'Orchestrator',
                  onExpand: () {},
                ),
              ],
            ),
          ),
        ),
      );
      await tester.pump(const Duration(milliseconds: 500));
      expect(find.byKey(const ValueKey('voice-mode-calling-name')), findsOne);
      expect(find.text('Calling…'), findsOneWidget);
      expect(find.text('Calling Orchestrator…'), findsOneWidget);
      expect(
        find.byKey(const ValueKey('voice-mode-calling-halo')),
        findsWidgets,
      );
      final focal = find.byKey(const ValueKey('voice-mode-focal')).first;
      final before = tester.getCenter(focal);
      h.s.events_
        ..add(ready)
        ..add(
          const VoiceEventView.caption(
            callId: callId,
            assistant: true,
            text: 'Good morning, Aaron. What is on your mind?',
            isFinal: false,
          ),
        );
      await tester.runAsync(settleVoice);
      await tester.pump(const Duration(milliseconds: 500));
      expect(
        find.byKey(const ValueKey('voice-mode-calling-name')),
        findsNothing,
      );
      expect(
        find.text('Good morning, Aaron. What is on your mind?'),
        findsWidgets,
      );
      expect(tester.getCenter(focal), before);
      expect(tester.takeException(), isNull);
      await tester.runAsync(h.c.end);
      await tester.pumpWidget(const SizedBox());
    });
  });

  group('Computer connect Orchestrator picture', () {
    const url = 'https://storage.example/bot-avatars/p/abc.png';

    Future<void> until(bool Function() done) async {
      final deadline = DateTime.now().add(const Duration(seconds: 5));
      while (!done()) {
        if (DateTime.now().isAfter(deadline)) {
          throw StateError('Timed out.');
        }
        await Future<void>.delayed(const Duration(milliseconds: 20));
      }
    }

    test('follows the picture the computer stores, and its Reset', () async {
      Object? identity = {'name': 'Juniper', 'imageUrl': url};
      const quill = 'bot_01m9zvx6rrebc8brr8wr269a40';
      var customBots = <Object?>[
        {'botId': quill, 'primaryChatId': 'p1', 'name': 'Quill'},
        {'botId': 'bot_bad', 'primaryChatId': 'p2', 'name': 'Bad'},
      ];
      final computer = FakeDesktopComputer(
        answers: {
          ...fakeInventoryAnswers(),
          'bots:list': (_) => {
            'bots': [
              {'botId': 'app_advisor', 'primaryChatId': null},
              ...customBots,
            ],
            'orchestrator': ?identity,
          },
        },
      );
      final rust = await RustTestComputer.connect(
        computer,
        protocolVersion: 34,
      );
      try {
        final link = rust.account.sessions.selected!.chats;
        BotGlyphView? glyph() => link.connection.orchestratorGlyph;
        await until(() => glyph() != null);
        expect(glyph(), const BotGlyphView.imageUrl(url: url));
        expect(link.connection.orchestratorName, 'Juniper');
        expect(link.connection.customBots, const [
          CustomBotView(
            botId: quill,
            projectId: 'bot--01m9zvx6rrebc8brr8wr269a40',
            primaryScopeId: 'home',
            name: 'Quill',
            primaryChatId: 'p1',
          ),
        ]);
        identity = <String, Object?>{};
        customBots = [];
        computer.pushChannel('bots:changed');
        await until(() => glyph() == null);
        expect(link.connection.orchestratorName, isNull);
        expect(link.connection.customBots, isEmpty);
        identity = {'imageUrl': url};
        computer.pushChannel('bots:changed');
        await until(() => glyph() is BotGlyphView_ImageUrl);
        identity = null;
        computer.pushChannel('bots:changed');
        await until(() => rust.inFlight == 0);
        await Future<void>.delayed(const Duration(milliseconds: 100));
        expect(glyph(), const BotGlyphView.imageUrl(url: url));
      } finally {
        await rust.dispose();
      }
    });

    for (final mode in [ThemeMode.light, ThemeMode.dark]) {
      testWidgets('shows the mark where the picture cannot load ($mode)', (
        tester,
      ) async {
        tester.view.physicalSize = const Size(390, 844);
        tester.view.devicePixelRatio = 1;
        addTearDown(tester.view.reset);
        await tester.pumpWidget(
          MaterialApp(
            theme: AppTheme.light,
            darkTheme: AppTheme.dark,
            themeMode: mode,
            home: const Center(
              child: OrchestratorGlyph(
                avatar: BotGlyphView.imageUrl(url: url),
                size: 40,
                fallback: Text('mark'),
              ),
            ),
          ),
        );
        expect(find.byType(BotPicture), findsOneWidget);
        expect(find.text('mark'), findsOneWidget);
        await tester.runAsync(
          () => Future<void>.delayed(const Duration(milliseconds: 200)),
        );
        await tester.pump();
        expect(tester.takeException(), isNull);
        expect(find.text('mark'), findsOneWidget);
        expect(find.byType(ClipOval), findsNothing);
      });
    }

    testWidgets('draws every Bot glyph and the voice mark as a circle', (
      tester,
    ) async {
      const png =
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==';
      final round = find.byWidgetPredicate(
        (widget) =>
            widget is Container &&
            widget.decoration is BoxDecoration &&
            (widget.decoration! as BoxDecoration).shape == BoxShape.circle,
      );
      Future<void> pump(Widget child) => tester.pumpWidget(
        MaterialApp(
          theme: AppTheme.dark,
          home: Center(child: child),
        ),
      );
      for (final glyph in const [
        BotGlyphView.default_(),
        BotGlyphView.icon(
          name: 'rocket',
          color: BotColorView.theme(key: 'categorical-3'),
        ),
        BotGlyphView.emoji(
          emoji: '🦊',
          color: BotColorView.theme(key: 'neutral'),
        ),
        BotGlyphView.image(mediaType: 'image/png', data: '%%%'),
      ]) {
        await pump(BotGlyph(value: glyph, size: 40));
        expect(round, findsOneWidget, reason: '$glyph');
        expect(tester.getSize(round), const Size.square(40));
      }
      await pump(
        const BotGlyph(
          value: BotGlyphView.image(mediaType: 'image/png', data: png),
          size: 40,
        ),
      );
      expect(
        find.descendant(
          of: find.byType(ClipOval),
          matching: find.byType(Image),
        ),
        findsOneWidget,
      );
      await pump(
        const VoiceModeIdentity(bot: null, projectId: 'project-1', size: 40),
      );
      expect(
        find.descendant(
          of: find.byType(ClipOval),
          matching: find.byType(Image),
        ),
        findsOneWidget,
      );
      expect(tester.getSize(find.byType(ClipOval)), const Size.square(40));
      await pump(
        Material(
          child: HomeBotStrip(
            bots: [
              HomeBotDestination(
                name: 'Juniper',
                glyph: const BotGlyphView.imageUrl(url: url),
                chat: HomeRecentChat(
                  key: 'juniper',
                  title: 'Juniper',
                  computerName: 'Studio',
                  attention: RecentChatAttention.none,
                  activityAt: null,
                  open: (_, _) async {},
                  isCurrent: () => false,
                ),
              ),
            ],
            onOpen: (_) {},
          ),
        ),
      );
      expect(round, findsOneWidget);
      expect(tester.getSize(round), const Size.square(48));
      for (final (glyph, drawn) in [
        (const BotGlyphView.default_(), findsOneWidget),
        (null, findsNothing),
      ]) {
        await pump(
          HomeOrchestratorDestination(
            builder: (_, _) => const SizedBox.shrink(),
            name: 'Juniper',
            glyph: glyph,
            child: HomeNavigationRail(
              tabs: const [HomeTab.advisor],
              selectedTab: null,
              onSelected: (_) {},
              listVisible: true,
              onToggleList: () {},
              onSearch: () {},
            ),
          ),
        );
        expect(find.byTooltip('Juniper'), findsOneWidget);
        expect(find.byType(BotGlyph), drawn, reason: '$glyph');
      }
      expect(tester.takeException(), isNull);
    });
  });

  group('Computer connect overview against a newer desktop', () {
    const newer = 1000000;
    const update =
        "Couldn't read this computer. Its desktop app is newer than this "
        "phone's app, so update the app on your phone.";
    const unreadable =
        "Couldn't read this computer's reply. If this keeps happening, send "
        'feedback from Settings.';

    Future<String?> rosterError(
      int protocolVersion,
      Object? Function(List<Object?>) roster,
    ) async {
      final rust = await RustTestComputer.connect(
        FakeDesktopComputer(
          answers: {...fakeInventoryAnswers(), 'projects:load': roster},
        ),
        protocolVersion: protocolVersion,
      );
      try {
        final controller = rust.account.sessions.selected!;
        await controller.refresh();
        final deadline = DateTime.now().add(const Duration(seconds: 5));
        while ((controller.overview.loading || rust.inFlight > 0) &&
            DateTime.now().isBefore(deadline)) {
          await Future<void>.delayed(const Duration(milliseconds: 20));
        }
        return controller.overview.error;
      } finally {
        await rust.dispose();
      }
    }

    Object? broken(List<Object?> _) => {'items': 'not a list'};

    test(
      'an unreadable roster from a newer desktop asks for an update',
      () async {
        expect(await rosterError(newer, broken), update);
      },
    );

    test('an unreadable roster from a checked desktop says so', () async {
      expect(await rosterError(35, broken), unreadable);
      expect(await rosterError(7, broken), unreadable);
    });

    test('a refusal from a newer desktop keeps its own message', () async {
      final error = await rosterError(
        newer,
        (_) => throw const DesktopIpcRefusal(
          'Projects are unavailable.',
          code: 'projects_unavailable',
        ),
      );
      expect(error, 'Projects are unavailable.');
    });
  });

  for (final mode in [ThemeMode.light, ThemeMode.dark]) {
    group('Computer connect chat ($mode)', () {
      late DeviceChatHarness harness;
      late FakeDesktopComputer computer;
      late DeviceChatsViewModel model;
      DeviceChatHarness? built;

      setUp(() async {
        built = null;
        harness = await buildChatHarness();
        built = harness;
        computer = harness.computer;
        model = harness.model;
      });

      tearDown(() async => built?.dispose());

      Future<void> openChat(WidgetTester tester, String id) =>
          harness.open(tester, id, mode: mode);

      testWidgets('renders the transcript and the worktree chats', (
        tester,
      ) async {
        await openChat(tester, 'chat-pkce');

        expect(find.text('Add PKCE to the mobile OAuth flow'), findsOneWidget);
        expect(find.textContaining('All 42 auth tests pass'), findsOneWidget);
        expect(find.byKey(const ValueKey('composer-stop')), findsNothing);

        final semantics = tester.ensureSemantics();
        expect(find.bySemanticsLabel('Agent steps: 1 bash'), findsOneWidget);
        semantics.dispose();
        expect(find.text('Run the auth tests'), findsNothing);
        await tester.tap(find.byKey(const ValueKey('turn-steps-seed-1')));
        await harness.settle(tester);
        expect(find.text('Run the auth tests'), findsOneWidget);
        expect(find.text('npm test -- auth'), findsOneWidget);

        await tester.tap(find.byKey(const ValueKey('chat-tabs-fab')));
        await tester.pumpAndSettle();
        expect(
          find.byKey(const ValueKey('chat-tab-chat-pkce')),
          findsOneWidget,
        );
        expect(
          find.descendant(
            of: find.byType(BottomSheet),
            matching: find.text('Widget test cleanup'),
          ),
          findsOneWidget,
        );
        expect(tester.takeException(), isNull);
        await tester.pumpWidget(const SizedBox());
      });

      testWidgets('reads the open Bot chat\'s picture again on bots:changed', (
        tester,
      ) async {
        const url = 'https://storage.example/bot-avatars/p/abc.png';
        const juniper = {
          'botId': 'app_advisor',
          'name': 'Juniper',
          'glyph': {'kind': 'default'},
        };
        computer.bot = {...juniper, 'imageUrl': url};
        await openChat(tester, 'chat-pkce');
        expect(model.state?.bot?.glyph, const BotGlyphView.imageUrl(url: url));
        computer.bot = juniper;
        computer.pushChannel('bots:changed');
        await harness.settle(tester);
        expect(model.state?.bot?.glyph, const BotGlyphView.default_());
        expect(tester.takeException(), isNull);
        await tester.pumpWidget(const SizedBox());
      });

      testWidgets('shows the voice turns the computer saved', (tester) async {
        Map<String, dynamic> voiceTurn(
          String id,
          String speaker,
          String text,
        ) => {
          'id': id,
          'role': 'system',
          'timestamp': 1764800000000,
          'blocks': [
            {
              'type': 'voice_turn',
              'speaker': speaker,
              'text': text,
              'timestamp': 1764800000000,
              'sessionId': 'session-1',
            },
          ],
        };
        final voice = await buildDeviceChatHarness(
          tester,
          computer: FakeDesktopComputer(
            transcripts: {
              'chat-pkce': [
                voiceTurn('voice-1', 'user', 'Did CI pass?'),
                voiceTurn('voice-2', 'agent', 'Yes, every check passed.'),
              ],
            },
          ),
        );
        addTearDown(voice.dispose);
        await voice.open(tester, 'chat-pkce', mode: mode);

        expect(
          find.descendant(
            of: find.byKey(const ValueKey('voice-turn-user-voice-1')),
            matching: find.text('Did CI pass?'),
          ),
          findsOneWidget,
        );
        expect(
          find.descendant(
            of: find.byKey(const ValueKey('voice-turn-agent-voice-2')),
            matching: find.text('Yes, every check passed.'),
          ),
          findsOneWidget,
        );
        expect(
          find.textContaining('Additional content is available'),
          findsNothing,
        );
        expect(tester.takeException(), isNull);
        await tester.pumpWidget(const SizedBox());
      });

      testWidgets('shows everything the computer saved, and reads what it '
          'keeps apart', (tester) async {
        final saved = await buildDeviceChatHarness(
          tester,
          computer: _everythingComputer(),
        );
        addTearDown(saved.dispose);
        await saved.open(tester, 'chat-all', mode: mode);
        Future<void> tap(Finder finder) async {
          await tester.ensureVisible(finder);
          await tester.tap(finder);
          await saved.settle(tester);
        }

        expect(
          find.textContaining('Chat initiated by PR Merged hook at'),
          findsOneWidget,
        );
        expect(find.textContaining('on your computer'), findsNothing);
        expect(find.byType(Image), findsOneWidget);
        expect(find.text('The build passes.'), findsOneWidget);
        expect(
          find.textContaining('Woke up: Background task finished · npm test'),
          findsOneWidget,
        );
        await tap(find.textContaining('Claude compacted this session'));
        expect(find.text('Kept the plan.'), findsOneWidget);

        await tap(find.byKey(const ValueKey('turn-steps-ask')));
        expect(find.byType(Image), findsNWidgets(2));
        expect(find.textContaining('delegate_review'), findsNothing);
        expect(find.text('Cancelled'), findsOneWidget);
        await tap(find.text('npm test'));
        expect(find.text('first lines'), findsOneWidget);
        await tap(find.text('Show more'));
        expect(find.text('first lines\nmiddle'), findsOneWidget);
        await tap(find.text('Show more'));
        expect(find.text('last words'), findsOneWidget);
        expect(find.text('Show more'), findsNothing);
        await tap(find.text('ls'));
        expect(find.text('README.md'), findsOneWidget);
        await tap(find.text('ls'));

        await tap(find.textContaining('Check the docs'));
        expect(find.text('Reading the guide.'), findsOneWidget);
        expect(find.text('guide.md'), findsOneWidget);
        await tap(find.textContaining('Review the plan'));
        expect(
          find.text("This agent's steps aren't available on your phone."),
          findsOneWidget,
        );
        await tap(find.text('Show result').last);
        expect(find.text('Looks good.'), findsOneWidget);
        expect(tester.takeException(), isNull);
        await tester.pumpWidget(const SizedBox());
      });

      testWidgets(
        'shows a quiet note for silent Bot turns, never the token (CAN-11194)',
        (tester) async {
          Map<String, dynamic> silent(String id, String? input) => {
            ...fakeMessage(id, 'assistant', [fakeText('[SILENCE]')]),
            if (input != null) ...{'silent': true, 'silentInput': input},
          };
          final transcript = [
            fakeMessage('ask-1', 'user', [fakeText('Anything new?')]),
            silent('quiet-1', null),
            fakeMessage('ask-2', 'user', [fakeText('Task finished')]),
            silent('quiet-2', 'background'),
            fakeMessage('ask-3', 'user', [fakeText('What ends a turn?')]),
            fakeMessage('answer-3', 'assistant', [
              fakeText('A Bot ends a turn with [SILENCE].'),
            ]),
          ];
          final quietComputer = FakeDesktopComputer(
            transcripts: {'chat-pkce': transcript},
            answers: {
              'chat:get-transcript-page': (args) {
                final older = switch (args) {
                  [{'before': _}] => true,
                  _ => false,
                };
                return {
                  'messages': older
                      ? transcript.sublist(0, 1)
                      : transcript.sublist(1),
                  'transcriptRevision': 1,
                  'totalMessages': transcript.length,
                  if (!older) 'before': 1,
                };
              },
            },
          );
          quietComputer.bot = {
            'botId': 'app_advisor',
            'name': 'Juniper',
            'glyph': {'kind': 'default'},
          };
          final quiet = await buildDeviceChatHarness(
            tester,
            computer: quietComputer,
          );
          addTearDown(quiet.dispose);
          await quiet.open(tester, 'chat-pkce', mode: mode);

          expect(find.text('Anything new?'), findsNothing);
          expect(find.text('Handled quietly'), findsNWidgets(2));
          await tester.runAsync(quiet.model.chats.loadOlder);
          await quiet.settle(tester);
          expect(find.text('Anything new?'), findsOneWidget);
          expect(find.text('No reply'), findsOneWidget);
          expect(find.text('Handled quietly'), findsOneWidget);
          expect(
            find.text('A Bot ends a turn with [SILENCE].'),
            findsOneWidget,
          );
          expect(find.textContaining('[SILENCE]'), findsOneWidget);

          void upsert(Map<String, dynamic> message) => quietComputer.push({
            'type': 'message.upserted',
            'chatId': 'chat-pkce',
            'message': message,
          });
          void runtime(String status) => quietComputer.push({
            'type': 'runtime.patched',
            'chatId': 'chat-pkce',
            'runtime': fakeRuntime(status),
          });
          runtime('streaming');
          upsert(fakeMessage('ask-4', 'user', [fakeText('And now?')]));
          Future<void> pumpLive() async {
            for (var i = 0; i < 10; i++) {
              await tester.runAsync(
                () => Future<void>.delayed(const Duration(milliseconds: 20)),
              );
              await tester.pump(const Duration(milliseconds: 100));
            }
          }

          for (final partial in ['[', '[SIL', '[SILENCE]']) {
            upsert(fakeMessage('quiet-4', 'assistant', [fakeText(partial)]));
            await pumpLive();
            expect(find.text('And now?'), findsOneWidget);
            expect(
              find.byKey(const ValueKey('remote-chat-working-indicator')),
              findsOneWidget,
            );
            expect(
              find.byKey(const ValueKey('message-content-quiet-4')),
              findsNothing,
            );
          }
          for (final partial in ['[SIL', '[SILENCE]']) {
            upsert(
              fakeMessage('quiet-4', 'assistant', [
                {
                  'type': 'tool_use',
                  'toolUseId': 'ask-tool',
                  'toolName': 'AskUserQuestion',
                  'input': '{"questions":[]}',
                },
                fakeText(partial),
              ]),
            );
            await pumpLive();
            expect(
              find.byKey(const ValueKey('message-content-quiet-4')),
              findsOneWidget,
            );
            expect(find.text(partial), findsNothing);
            expect(find.text('No reply'), findsOneWidget);
            expect(find.text('Handled quietly'), findsOneWidget);
          }
          runtime('idle');
          await quiet.settle(tester);
          expect(find.text('No reply'), findsNWidgets(2));
          upsert(silent('quiet-4', 'person'));
          await quiet.settle(tester);
          expect(find.text('No reply'), findsNWidgets(2));
          expect(find.textContaining('[SILENCE]'), findsOneWidget);
          expect(tester.takeException(), isNull);
          await tester.pumpWidget(const SizedBox());
        },
      );

      testWidgets('sends a message and streams the reply', (tester) async {
        await openChat(tester, 'chat-pkce');
        computer.heldReply = Completer<void>();

        await tester.enterText(
          find.byKey(const ValueKey('composer-draft')),
          'Deploy the fix',
        );
        await harness.settle(tester);
        await tester.tap(find.byKey(const ValueKey('composer-send')));
        await tester.runAsync(
          () =>
              computer.partialReply.future.timeout(const Duration(seconds: 5)),
        );
        for (var i = 0; i < 10; i++) {
          await tester.runAsync(
            () => Future<void>.delayed(const Duration(milliseconds: 20)),
          );
          await tester.pump(const Duration(milliseconds: 100));
        }

        expect(find.text('Deploying now.'), findsOneWidget);
        expect(find.byKey(const ValueKey('composer-stop')), findsOneWidget);
        computer.heldReply!.complete();
        await tester.runAsync(
          () => computer.replied.future.timeout(const Duration(seconds: 5)),
        );
        await harness.settle(tester);
        final send = computer.calls
            .lastWhere((c) => c.channel == 'chat:send-message')
            .args
            .single;
        expect(send, isA<Map<String, dynamic>>());
        final request = send as Map<String, dynamic>;
        expect(request['chatId'], 'chat-pkce');
        expect(request['text'], 'Deploy the fix');
        expect(find.text('Deploy the fix'), findsOneWidget);
        expect(
          find.textContaining('the diff is ready for review'),
          findsOneWidget,
        );
        expect(find.byKey(const ValueKey('composer-stop')), findsNothing);
        expect(tester.takeException(), isNull);
        await tester.pumpWidget(const SizedBox());
      });

      testWidgets('shows and answers a question the desktop tool asks', (
        tester,
      ) async {
        await openChat(tester, 'chat-pkce');
        final question = {
          'requestId': 'request-1',
          'chatId': 'chat-pkce',
          'toolUseId': 'toolu_ask',
          'questions': [
            {
              'question': 'Which flow should ship first?',
              'options': ['PKCE', 'Device code'],
              'control': 'buttons',
            },
          ],
        };
        computer.push({
          'type': 'message.upserted',
          'chatId': 'chat-pkce',
          'message': fakeMessage('ask-1', 'assistant', [
            {
              'type': 'tool_use',
              'toolUseId': 'toolu_ask',
              'toolName': 'mcp__canopy_ui__AskUserQuestion',
              'input': jsonEncode({'questions': question['questions']}),
            },
          ]),
        });
        computer.push({
          'type': 'pending_question.upserted',
          'question': question,
        });
        computer.push({
          'type': 'runtime.patched',
          'chatId': 'chat-pkce',
          'runtime': fakeRuntime('awaiting_input'),
        });
        Future<void> pumpRunning() async {
          for (var i = 0; i < 10; i++) {
            await tester.runAsync(
              () => Future<void>.delayed(const Duration(milliseconds: 20)),
            );
            await tester.pump(const Duration(milliseconds: 100));
          }
        }

        await pumpRunning();
        expect(find.text('Which flow should ship first?'), findsOneWidget);
        expect(find.byKey(const ValueKey('message-ask-1')), findsOneWidget);
        expect(find.byKey(const ValueKey('run-ask-1')), findsNothing);
        expect(
          find.descendant(
            of: find.byKey(const ValueKey('message-ask-1')),
            matching: find.byIcon(Icons.help_outline),
          ),
          findsOneWidget,
        );

        await tester.tap(find.text('Device code'));
        await pumpRunning();
        await tester.tap(
          find.byKey(const ValueKey('question-submit-request-1')),
        );
        await pumpRunning();
        final answers = [
          for (final call in computer.calls)
            if (call.channel == 'chat:command')
              if (call.args.single case {
                'command': {'type': 'chat.answer_question'} && final command,
              })
                command,
        ];
        expect(answers, hasLength(1));
        expect(answers.single, {
          'type': 'chat.answer_question',
          'chatId': 'chat-pkce',
          'questionId': 'request-1',
          'answers': [
            {
              'question': 'Which flow should ship first?',
              'selectedOptions': ['Device code'],
            },
          ],
        });

        computer.push({
          'type': 'pending_question.upserted',
          'question': {
            ...question,
            'answers': (answers.single as Map)['answers'],
            'answeredAt': 1767225600000,
          },
        });
        await pumpRunning();
        expect(
          find.byKey(const ValueKey('question-submit-request-1')),
          findsNothing,
        );
        expect(tester.takeException(), isNull);
        await tester.pumpWidget(const SizedBox());
      });

      testWidgets('switches chats from the tabs sheet', (tester) async {
        await openChat(tester, 'chat-pkce');

        await tester.tap(find.byKey(const ValueKey('chat-tabs-fab')));
        await tester.pumpAndSettle();
        await tester.tap(find.byKey(const ValueKey('chat-tab-chat-cleanup')));
        await tester.runAsync(
          () => Future<void>.delayed(const Duration(milliseconds: 20)),
        );
        await harness.settle(tester);

        expect(model.state?.ref.id, 'chat-cleanup');
        expect(find.text('Remove the flaky widget tests'), findsOneWidget);
        expect(find.text('Add PKCE to the mobile OAuth flow'), findsNothing);
        expect(tester.takeException(), isNull);
        await tester.pumpWidget(const SizedBox());
      });
    });
  }

  group('Visuals an agent showed', () {
    setUp(rootBundle.clear);

    testWidgets('one shows in the chat, opens full screen and closes when '
        'the feature turns off', (tester) async {
      final pages = FakeArtifactPages.install();
      final artifacts = _Artifacts();
      final harness = await buildDeviceChatHarness(
        tester,
        computer: _visualComputer(['<h1>Runs</h1>']),
        wrap: (app) =>
            pages.provide(ArtifactsScope(access: artifacts, child: app)),
      );
      addTearDown(harness.dispose);
      await harness.open(tester, 'chat-visuals');
      await _settleVisuals(tester);

      expect(pages.single.html, '<h1>Runs</h1>');
      expect(pages.single.settings.javaScriptBridgeEnabled, isFalse);
      expect(
        await pages.single.mayRequest('https://example.com/pixel.png'),
        isFalse,
      );
      expect(
        await pages.single.mayRequest('https://cdn.jsdelivr.net/npm/chart.js'),
        isTrue,
      );
      final semantics = tester.ensureSemantics();
      final card = find.bySemanticsLabel('Visual: Weekly runs 0');
      expect(card, findsOneWidget);
      semantics.dispose();
      expect(find.text('Here is view 0.'), findsOneWidget);

      await tester.tap(find.text('Weekly runs 0'));
      await _settleVisuals(tester);
      expect(find.text('From this chat'), findsOneWidget);
      expect(pages.single.html, '<h1>Runs</h1>');
      expect(pages.opened, hasLength(2));

      await tester.tap(find.byTooltip('Close'));
      await tester.pump();
      expect(find.byType(Image), findsWidgets);
      await _settleVisuals(tester);
      expect(find.text('From this chat'), findsNothing);
      expect(pages.single.html, '<h1>Runs</h1>');
      expect(pages.opened, hasLength(3));
      await tester.tap(find.text('Weekly runs 0'));
      await _settleVisuals(tester);
      expect(find.text('From this chat'), findsOneWidget);

      artifacts.enabled = false;
      await _settleVisuals(tester);
      expect(find.text('From this chat'), findsNothing);
      expect(find.text('Weekly runs 0'), findsNothing);
      expect(pages.open, isEmpty);
      expect(find.text('Here is view 0.'), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
      await tester.pump(const Duration(seconds: 2));
    });

    testWidgets('one stops behind full-screen voice mode and comes back when '
        'it is minimized', (tester) async {
      final pages = FakeArtifactPages.install();
      final harness = await buildDeviceChatHarness(
        tester,
        computer: _visualComputer(['<h1>Runs</h1>'], voiceCall: true),
        wrap: (app) =>
            pages.provide(ArtifactsScope(access: _Artifacts(), child: app)),
      );
      addTearDown(harness.dispose);
      await harness.open(
        tester,
        'chat-visuals',
        screen: (model) => MultiProvider(
          providers: [
            ListenableProvider<ComputerAccountModel>.value(
              value: harness.account,
            ),
            Provider<VoiceCallPlatform>.value(value: FakeVoiceCallPlatform()),
          ],
          child: DeviceChatScreen(
            model: model,
            attachmentPicker: FakeAttachmentPicker(),
          ),
        ),
      );
      await _settleVisuals(tester);
      expect(pages.single.html, '<h1>Runs</h1>');

      await tester.tap(find.byTooltip('Voice mode'));
      await _settleVisuals(tester);
      expect(find.byType(VoiceModeView), findsOneWidget);
      expect(pages.open, isEmpty);

      await tester.tap(find.byTooltip('Minimize'));
      await _settleVisuals(tester);
      expect(find.byType(VoiceModeView), findsNothing);
      expect(find.byType(VoiceModeBar), findsOneWidget);
      expect(pages.single.html, '<h1>Runs</h1>');
      expect(pages.opened, hasLength(2));
      await tester.pumpWidget(const SizedBox());
      await tester.pump(const Duration(minutes: 1));
    });

    testWidgets('one stops while another tab is in front of its chat', (
      tester,
    ) async {
      final pages = FakeArtifactPages.install();
      final selected = ValueNotifier(HomeTab.advisor);
      addTearDown(selected.dispose);
      final harness = await buildDeviceChatHarness(
        tester,
        computer: _visualComputer(['<h1>Runs</h1>']),
        wrap: (app) =>
            pages.provide(ArtifactsScope(access: _Artifacts(), child: app)),
      );
      addTearDown(harness.dispose);
      await harness.open(
        tester,
        'chat-visuals',
        screen: (model) => ValueListenableBuilder(
          valueListenable: selected,
          builder: (_, tab, _) => HomeTabStack(
            tabs: HomeTab.values,
            selected: tab,
            contentFor: (tab) => tab == HomeTab.advisor
                ? DeviceChatScreen(
                    model: model,
                    attachmentPicker: FakeAttachmentPicker(),
                  )
                : const SizedBox.shrink(),
          ),
        ),
      );
      await _settleVisuals(tester);
      expect(pages.single.html, '<h1>Runs</h1>');

      selected.value = HomeTab.artifacts;
      await _settleVisuals(tester);
      expect(pages.open, isEmpty);

      selected.value = HomeTab.advisor;
      await _settleVisuals(tester);
      expect(pages.single.html, '<h1>Runs</h1>');
      expect(pages.opened, hasLength(2));
      await tester.pumpWidget(const SizedBox());
      await tester.pump(const Duration(seconds: 2));
    });

    testWidgets('Home keeps its preview of a chat read a moment ago when the '
        'feature turns on or off', (tester) async {
      final pages = FakeArtifactPages.install();
      final artifacts = _Artifacts();
      final harness = await buildDeviceChatHarness(
        tester,
        computer: _visualComputer(['<h1>Runs</h1>'], others: ['chat-other']),
        wrap: (app) =>
            pages.provide(ArtifactsScope(access: artifacts, child: app)),
      );
      addTearDown(harness.dispose);
      await harness.open(tester, 'chat-visuals');
      await _settleVisuals(tester);
      final key = harness.model.state!.ref.key;

      for (final enabled in [false, true]) {
        await harness.select(tester, 'chat-other');
        await _settleVisuals(tester);
        artifacts.enabled = enabled;
        await _settleVisuals(tester);
        expect(
          harness.model.feed.cachedTranscript(key)?.rows.map((row) => row.key),
          contains('message-reply-0'),
        );
        await harness.select(tester, 'chat-visuals');
        await _settleVisuals(tester);
        expect(find.text('Here is view 0.'), findsOneWidget);
        expect(
          find.text('Weekly runs 0'),
          enabled ? findsOneWidget : findsNothing,
        );
      }
      await tester.pumpWidget(const SizedBox());
      await tester.pump(const Duration(seconds: 2));
    });

    testWidgets('while the feature is off a running turn folds its steps as '
        'if there were none', (tester) async {
      final pages = FakeArtifactPages.install();
      Map<String, Object?> bash(int index) => {
        'type': 'tool_use',
        'toolUseId': 'bash-$index',
        'toolName': 'Bash',
        'input': '{"command":"ls"}',
      };
      final shown = _visualResult('<h1>Runs</h1>', index: 0);
      final artifacts = _Artifacts().._enabled = false;
      Future<List<String?>> rows(Map<String, Object?> result) async {
        final computer = FakeDesktopComputer(
          tabs: [fakeTab('chat-visuals', 'Weekly runs')],
          transcripts: {
            'chat-visuals': [
              fakeMessage('ask', 'user', [fakeText('Show the runs')]),
              for (var i = 0; i < 4; i++)
                fakeMessage('before-$i', 'assistant', [bash(i)]),
              fakeMessage('show', 'assistant', [
                {
                  'type': 'tool_use',
                  'toolUseId': 'tool-0',
                  'toolName': 'mcp__canopy__ShowVisual',
                  'input': '{}',
                },
                result,
              ]),
              for (var i = 4; i < 8; i++)
                fakeMessage('after-$i', 'assistant', [bash(i)]),
            ],
          },
          answers: {
            'chat:read-visual': (_) => throw const DesktopIpcRefusal('Busy'),
          },
        );
        final harness = await buildDeviceChatHarness(
          tester,
          computer: computer,
          wrap: (app) =>
              pages.provide(ArtifactsScope(access: artifacts, child: app)),
        );
        addTearDown(harness.dispose);
        await harness.open(tester, 'chat-visuals');
        computer.push({
          'type': 'runtime.patched',
          'chatId': 'chat-visuals',
          'runtime': fakeRuntime('streaming'),
        });
        await _settleVisuals(tester);
        return [for (final row in harness.model.feed.project()) row.key];
      }

      final plain = await rows({...shown}..remove('visualRef'));
      expect(plain, contains('run-before-0'));
      expect(await rows(shown), plain);

      artifacts.enabled = true;
      final visible = await rows(shown);
      expect(visible, contains('visual-show-tool-0'));
      expect(visible.length, greaterThan(plain.length));
      await tester.pumpWidget(const SizedBox());
      await tester.pump(const Duration(seconds: 2));
    });

    testWidgets('one that draws late grows its card and its picture', (
      tester,
    ) async {
      final pages = FakeArtifactPages.install()..height = null;
      final harness = await buildDeviceChatHarness(
        tester,
        computer: _visualComputer(['<h1>Runs</h1>']),
        wrap: (app) =>
            pages.provide(ArtifactsScope(access: _Artifacts(), child: app)),
      );
      addTearDown(harness.dispose);
      await harness.open(tester, 'chat-visuals');
      final page = pages.single;
      await _settleVisuals(tester, rounds: 20);
      expect(page.snapshots, 0);

      double shown() => tester
          .getSize(find.byKey(const ValueKey('artifact-web-view')))
          .height;
      page.height = 120;
      await _settleVisuals(tester, rounds: 20);
      expect(shown(), 120);
      final early = page.snapshots;
      expect(early, greaterThan(0));

      page.height = 300;
      await _settleVisuals(tester, rounds: 20);
      expect(shown(), 300);
      expect(page.snapshots, greaterThan(early));
      await tester.pumpWidget(const SizedBox());
      await tester.pump(const Duration(seconds: 2));
    });

    testWidgets('a long chat keeps at most three pages open', (tester) async {
      final pages = FakeArtifactPages.install();
      final harness = await buildDeviceChatHarness(
        tester,
        computer: _visualComputer([
          for (var i = 0; i < 12; i++) '<h1>Runs $i</h1>',
        ]),
        wrap: (app) =>
            pages.provide(ArtifactsScope(access: _Artifacts(), child: app)),
      );
      addTearDown(harness.dispose);
      await harness.open(tester, 'chat-visuals');
      await _settleVisuals(tester);
      expect(pages.open, isNotEmpty);
      for (var i = 0; i < 18; i++) {
        await tester.drag(find.byType(Scrollable).first, const Offset(0, 500));
        await _settleVisuals(tester, rounds: 3);
        expect(pages.open.length, lessThanOrEqualTo(3));
        final chat = tester.getRect(find.byType(Scrollable).first);
        for (final page in find.byType(ArtifactWebView).evaluate()) {
          final card = tester.getRect(find.byWidget(page.widget));
          expect(card.overlaps(chat), isTrue, reason: '$card in $chat');
        }
      }
      expect({for (final page in pages.opened) page.html}, hasLength(12));

      final list = tester.state<ScrollableState>(find.byType(Scrollable).first);
      for (var i = 0; i < 12; i++) {
        list.position.jumpTo(list.position.pixels + 100);
        await _settleVisuals(tester, rounds: 3);
        final chat = tester.getRect(find.byType(Scrollable).first);
        for (final row in find.byType(ChatVisualRow).evaluate()) {
          final visual = find.byWidget(row.widget);
          if (chat.intersect(tester.getRect(visual)).height < 60) continue;
          expect(
            find.descendant(of: visual, matching: find.byType(ArtifactWebView)),
            findsOneWidget,
          );
        }
      }
      await tester.pumpWidget(const SizedBox());
      await tester.pump(const Duration(seconds: 2));
    });

    testWidgets('ones scrolled past are never asked for, and those already '
        'asked for keep their place until answered', (tester) async {
      final pages = FakeArtifactPages.install();
      final documents = [for (var i = 0; i < 12; i++) '<h1>Runs $i</h1>'];
      final asked = <int>[];
      final answered = Completer<void>();
      final harness = await buildDeviceChatHarness(
        tester,
        computer: _visualComputer(
          documents,
          answer: (args) => switch (args) {
            [{'reference': {'sha256': final String hash}}] => () async {
              final index = documents.indexWhere(
                (html) => '${sha256.convert(utf8.encode(html))}' == hash,
              );
              asked.add(index);
              await answered.future;
              final bytes = utf8.encode(documents[index]);
              return {
                'offset': 0,
                'length': bytes.length,
                'byteLength': bytes.length,
                'sha256': hash,
                'data': base64Encode(bytes),
              };
            }(),
            _ => throw ArgumentError.value(args),
          },
        ),
        wrap: (app) =>
            pages.provide(ArtifactsScope(access: _Artifacts(), child: app)),
      );
      addTearDown(harness.dispose);
      await harness.open(tester, 'chat-visuals');
      await _settleVisuals(tester);

      final list = find.byType(Scrollable).first;
      final bottom = tester.getBottomLeft(list).dy;
      double top(int index) => tester
          .getTopLeft(find.text('Weekly runs $index', skipOffstage: false))
          .dy;
      Future<void> scrollUntil(bool Function() there) async {
        for (var i = 0; i < 40 && !there(); i++) {
          await tester.drag(list, const Offset(0, 120));
          await _settleVisuals(tester, rounds: 2);
        }
        expect(there(), isTrue);
      }

      bool built(int index) => find
          .text('Weekly runs $index', skipOffstage: false)
          .evaluate()
          .isNotEmpty;
      await scrollUntil(() => built(9) && top(9) > 120);
      expect(asked, [11, 10]);
      await tester.tap(find.text('Weekly runs 9'));
      await _settleVisuals(tester);
      await tester.tap(find.byTooltip('Close'));
      await _settleVisuals(tester);
      final finger = await tester.startGesture(tester.getCenter(list));
      for (var i = 0; i < 40 && top(9) <= bottom; i++) {
        await finger.moveBy(const Offset(0, 30));
        await tester.pump(const Duration(milliseconds: 100));
      }
      expect(top(9), greaterThan(bottom));
      expect(asked, [11, 10]);
      expect(pages.open, isEmpty);

      answered.complete();
      await _settleVisuals(tester);
      expect(asked, isNot(contains(9)));
      await finger.up();
      await _settleVisuals(tester);
      expect(asked.take(3), [11, 10, 8]);
      expect(pages.opened.first.html, documents[8]);
      await tester.pumpWidget(const SizedBox());
      await tester.pump(const Duration(seconds: 2));
    });

    testWidgets('one dragged off the screen closes before the finger lifts', (
      tester,
    ) async {
      final pages = FakeArtifactPages.install();
      final harness = await buildDeviceChatHarness(
        tester,
        computer: _visualComputer([
          for (var i = 0; i < 4; i++) '<h1>Runs $i</h1>',
        ]),
        wrap: (app) =>
            pages.provide(ArtifactsScope(access: _Artifacts(), child: app)),
      );
      addTearDown(harness.dispose);
      await harness.open(tester, 'chat-visuals');
      await _settleVisuals(tester);
      bool runs() => pages.open.any((page) => page.html == '<h1>Runs 3</h1>');
      expect(runs(), isTrue);

      final list = find.byType(Scrollable).first;
      final bottom = tester.getBottomLeft(list).dy;
      final card = find.text('Weekly runs 3', skipOffstage: false);
      final finger = await tester.startGesture(tester.getCenter(list));
      for (var i = 0; i < 40 && tester.getTopLeft(card).dy <= bottom; i++) {
        expect(runs(), isTrue);
        await finger.moveBy(const Offset(0, 30));
        await tester.pump(const Duration(milliseconds: 100));
      }
      await tester.pump();
      expect(card, findsOneWidget);
      expect(runs(), isFalse);

      await finger.up();
      await _settleVisuals(tester);
      await tester.pumpWidget(const SizedBox());
      await tester.pump(const Duration(seconds: 2));
    });

    testWidgets('one a computer was too old for shows once it is updated', (
      tester,
    ) async {
      final pages = FakeArtifactPages.install();
      var outdated = true;
      const html = '<h1>Runs</h1>';
      final bytes = utf8.encode(html);
      final harness = await buildDeviceChatHarness(
        tester,
        computer: _visualComputer(
          [html],
          answer: (_) => outdated
              ? throw const DesktopIpcRefusal(
                  'Unavailable',
                  code: 'remote_channel_unavailable',
                )
              : {
                  'offset': 0,
                  'length': bytes.length,
                  'byteLength': bytes.length,
                  'sha256': '${sha256.convert(bytes)}',
                  'data': base64Encode(bytes),
                },
        ),
        wrap: (app) =>
            pages.provide(ArtifactsScope(access: _Artifacts(), child: app)),
      );
      addTearDown(harness.dispose);
      await harness.open(tester, 'chat-visuals');
      await _settleVisuals(tester);
      final update = find.text('Update the app on your computer to see this.');
      expect(update, findsOneWidget);

      outdated = false;
      final chats = harness.model.chats;
      await tester.runAsync(() => chats.setConnected(false));
      await _settleVisuals(tester);
      await tester.runAsync(() async {
        await chats.setConnected(true);
        await chats.refreshCatalog();
        await chats.reader.restoreConnection(catalogLoaded: true);
      });
      await _settleVisuals(tester);
      expect(update, findsNothing);
      expect(pages.single.html, html);
      await tester.pumpWidget(const SizedBox());
      await tester.pump(const Duration(seconds: 2));
    });

    for (final (name, answer, text) in [
      (
        'a computer that predates them asks for an update',
        (List<Object?> _) => throw const DesktopIpcRefusal(
          'Unavailable',
          code: 'remote_channel_unavailable',
        ),
        'Update the app on your computer to see this.',
      ),
      (
        'bytes that do not match the reference never render',
        (List<Object?> args) => switch (args) {
          [
            {
              'reference': {
                'byteLength': final int length,
                'sha256': final String hash,
              },
            },
          ] =>
            {
              'offset': 0,
              'length': length,
              'byteLength': length,
              'sha256': hash,
              'data': base64Encode(List.filled(length, 65)),
            },
          _ => throw ArgumentError.value(args),
        },
        "This visual didn't load correctly.",
      ),
    ]) {
      testWidgets(name, (tester) async {
        final pages = FakeArtifactPages.install();
        final harness = await buildDeviceChatHarness(
          tester,
          computer: _visualComputer(['<h1>Runs</h1>'], answer: answer),
          wrap: (app) =>
              pages.provide(ArtifactsScope(access: _Artifacts(), child: app)),
        );
        addTearDown(harness.dispose);
        await harness.open(tester, 'chat-visuals');
        await _settleVisuals(tester);
        expect(find.text(text), findsOneWidget);
        expect(pages.opened, isEmpty);
        await tester.pumpWidget(const SizedBox());
        await tester.pump(const Duration(seconds: 2));
      });
    }
  });
}

final class _Artifacts extends ArtifactsAccess {
  bool _enabled = true;

  @override
  bool get enabled => _enabled;
  set enabled(bool value) {
    _enabled = value;
    notifyListeners();
  }

  @override
  int get session => 1;

  @override
  ArtifactLink? linkedArtifact(String href) => null;

  @override
  void openArtifact(BuildContext context, ArtifactLink link) {}

  @override
  Widget buildList({required bool active}) => const SizedBox.shrink();
}

Future<void> _settleVisuals(WidgetTester tester, {int rounds = 10}) async {
  for (var i = 0; i < rounds; i++) {
    await tester.runAsync(
      () => Future<void>.delayed(const Duration(milliseconds: 20)),
    );
    await tester.pump(const Duration(milliseconds: 100));
  }
}

FakeDesktopComputer _everythingComputer() {
  final hash = 'a' * 64;
  const pages = {
    0: {'text': 'first lines\nmiddle\nlast ', 'nextOffset': 24},
    24: {'text': 'words'},
  };
  Map<String, dynamic> tool(
    String id,
    String name,
    Map<String, Object?> input,
  ) => {'type': 'tool_use', 'toolUseId': id, 'name': name, 'input': input};
  Map<String, dynamic> step(String id, Map<String, dynamic> block) => {
    ...fakeMessage(id, 'assistant', [block]),
    'parentToolUseId': 'agent-1',
  };
  return FakeDesktopComputer(
    tabs: [fakeTab('chat-all', 'Everything')],
    transcripts: {
      'chat-all': [
        fakeMessage('ask', 'user', [
          {
            'type': 'hook_info',
            'triggerName': 'pr:merged',
            'timestamp': 1767225600000,
          },
          fakeText('Check the build'),
        ]),
        fakeMessage('work', 'assistant', [
          tool('tool-1', 'Bash', {'command': 'npm test'}),
          tool('agent-1', 'Agent', {
            'description': 'Check the docs',
            'prompt': 'Read the guide',
          }),
          tool('tool-3', 'delegate_review', {'task': 'Review'}),
          {
            'type': 'image',
            'path': '/tmp/step.png',
            'dataUrl': 'data:image/png;base64,${base64Encode(plainPng(8, 8))}',
          },
        ]),
        step('step-1', fakeText('Reading the guide.')),
        step('step-2', tool('tool-2', 'Read', {'file_path': '/docs/guide.md'})),
        fakeMessage('results', 'user', [
          {
            'type': 'tool_result',
            'toolUseId': 'tool-1',
            'output': 'first lines',
            'fullOutputRef': {
              'version': 1,
              'artifactId': 'sha256-v1-$hash',
              'byteLength': 29,
              'sha256': hash,
              'encoding': 'utf-8',
              'mediaType': 'text/plain',
            },
          },
          {'type': 'tool_result', 'toolUseId': 'agent-1', 'output': 'Done.'},
        ]),
        fakeMessage('more', 'assistant', [
          tool('tool-4', 'Bash', {'command': 'ls'}),
        ]),
        fakeMessage('notes', 'assistant', [
          {
            'type': 'compaction_info',
            'provider': 'claude',
            'timestamp': 1767225600000,
            'summary': 'Kept the plan.',
          },
          {'type': 'wake_boundary', 'turnId': 'turn-1'},
          {'type': 'image', 'path': '/tmp/chart.png', 'alt': 'Chart'},
          fakeText('The build passes.'),
          {
            'type': 'delegated_agent_call',
            'agentBlockId': 'agent-2',
            'parentToolCallId': 'tool-3',
            'status': 'cancelled',
            'description': 'Review the plan',
            'finalText': 'Looks good.',
          },
        ]),
        fakeMessage('woke', 'system', [
          {
            'type': 'turn_timer',
            'turnId': 'turn-2',
            'spawnedBy': {'toolUseId': 'tool-1'},
            'startedAt': 1767225600000,
            'completedAt': 1767225660000,
          },
        ]),
        fakeMessage('late', 'user', [
          {'type': 'tool_result', 'toolUseId': 'tool-4', 'output': 'README.md'},
        ]),
        fakeMessage('after', 'assistant', [fakeText('The tests passed.')]),
      ],
    },
    answers: {
      'chat:read-tool-output': (args) => switch (args) {
        [{'messageId': 'results', 'offset': final int offset}] => {
          ...pages[offset]!,
          'byteLength': 29,
        },
        _ => throw ArgumentError.value(args),
      },
      'chat:read-image-block': (args) => switch (args) {
        [{'messageId': 'notes', 'blockOrdinal': 2}] => {
          'dataUrl': 'data:image/png;base64,${base64Encode(plainPng(8, 8))}',
        },
        _ => throw ArgumentError.value(args),
      },
    },
  );
}

Map<String, Object?> _visualResult(String html, {required int index}) {
  final bytes = utf8.encode(html);
  final hash = '${sha256.convert(bytes)}';
  return {
    'type': 'tool_result',
    'toolUseId': 'tool-$index',
    'output': 'Shown.',
    'visualRef': {
      'version': 1,
      'visualId': 'vis_00000000-0000-4000-8000-${'$index'.padLeft(12, '0')}',
      'artifactId': 'sha256-v1-$hash',
      'byteLength': bytes.length,
      'sha256': hash,
      'mediaType': 'text/html',
      'title': 'Weekly runs $index',
      'maxHeight': 420,
    },
  };
}

FakeDesktopComputer _visualComputer(
  List<String> documents, {
  Object? Function(List<Object?> args)? answer,
  List<String> others = const [],
  bool voiceCall = false,
}) {
  final byHash = {
    for (final html in documents)
      '${sha256.convert(utf8.encode(html))}': utf8.encode(html),
  };
  return FakeDesktopComputer(
    features: {'voiceCall': voiceCall},
    tabs: [
      fakeTab('chat-visuals', 'Weekly runs'),
      for (final id in others) fakeTab(id, 'Other'),
    ],
    transcripts: {
      for (final id in others)
        id: [
          fakeMessage('hello', 'user', [fakeText('Anything?')]),
          fakeMessage('nothing', 'assistant', [fakeText('Nothing to see.')]),
        ],
      'chat-visuals': [
        for (final index in documents.asMap().keys) ...[
          fakeMessage('ask-$index', 'user', [fakeText('Show view $index')]),
          fakeMessage('show-$index', 'assistant', [
            {
              'type': 'tool_use',
              'toolUseId': 'tool-$index',
              'name': 'mcp__canopy__ShowVisual',
              'input': {'title': 'Weekly runs $index'},
            },
          ]),
          fakeMessage('shown-$index', 'user', [
            _visualResult(documents[index], index: index),
          ]),
          fakeMessage('reply-$index', 'assistant', [
            fakeText('Here is view $index.'),
          ]),
        ],
      ],
    },
    answers: {
      'voice-call:signal': (_) => {
        'version': 2,
        'available': false,
        'reason': 'speech_models_downloading',
        'speechModels': {'state': 'downloading'},
      },
      'chat:read-visual':
          answer ??
          (args) => switch (args) {
            [{'reference': {'sha256': final String hash}}] => {
              'offset': 0,
              'length': byHash[hash]!.length,
              'byteLength': byHash[hash]!.length,
              'sha256': hash,
              'data': base64Encode(byHash[hash]!),
            },
            _ => throw ArgumentError.value(args),
          },
    },
  );
}
