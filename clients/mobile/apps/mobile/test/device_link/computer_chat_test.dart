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
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:mobile/core/design-system/bot/bot_glyph.dart';
import 'package:mobile/core/design-system/bot/bot_picture.dart';
import 'package:mobile/device_link/desktop/ipc.dart';
import 'package:mobile/ui/core/navigation/home_orchestrator_destination.dart';
import 'package:mobile/ui/core/navigation/home_recent_chats.dart';
import 'package:mobile/ui/core/orchestrator_glyph.dart';
import 'package:mobile/ui/core/theme.dart';
import 'package:mobile/ui/features/device_link/chats_view_model.dart';
import 'package:mobile/ui/features/device_link/computer_connect/home_bot_strip.dart';
import 'package:mobile/ui/features/device_link/computer_connect/voice_call/voice_greetings.dart';
import 'package:mobile/ui/features/device_link/computer_connect/voice_call/voice_mode_bar.dart';
import 'package:mobile/ui/features/device_link/computer_connect/voice_call/voice_mode_focal.dart';
import 'package:mobile/ui/features/device_link/computer_connect/voice_call/voice_mode_state.dart';
import 'package:mobile/ui/features/device_link/computer_connect/voice_call/voice_mode_view.dart';

import '../support/device_chat_harness.dart';
import '../support/fake_desktop_computer.dart';
import '../support/fake_voice_call.dart';
import '../support/rust_test_computer.dart';

// Golden: a Computer connect chat on a connected computer shows the chat's
// transcript and its sibling chats, a sent message reaches the computer and
// the reply the computer streams back renders in the transcript, and the tabs
// sheet switches to another chat's transcript. A question the desktop's own
// question tool asks shows its card and a question row, and answering it
// writes one answer. The production Rust core
// connects to a scripted desktop that supplies the replies and pushes.
//
// CAN-8470: voice turns the computer saved in a chat, from desktop voice
// mode or a phone's call, show when the chat opens: the person's words in a
// user bubble and the voice agent's after the voice mode glyph.
//
// CAN-8980: the protocol a desktop's hello announces reaches the overview. A
// Projects roster that cannot be read asks for a phone update only from a
// desktop newer than the core was checked against; a refusal keeps its own
// message.
//
// CAN-10020: the Orchestrator's image avatar the computer's `bots:list`
// names after the hello reaches the phone's connection as its cloud URL, and
// a `bots:changed` push (a picture stored, Reset) reads it again without a
// reconnect, as it does the open Bot chat's identity. Drawn where the
// picture can't load, the Orchestrator's own mark shows. The custom Bots it
// lists after the Orchestrator reach the connection, which Home shows as
// its Bot strip, and follow the same push. Every kind of Bot
// glyph, and voice mode's product mark, is a circle, so it sits evenly
// inside voice mode's round rings.
//
// A phone's voice call is placed like a phone call: the outgoing screen and
// a ringback while the computer connects media and holds the greeting's
// audio, answered only once both are ready, in either order, when the ring
// stops before the microphone opens and the computer is told to begin. Any
// end stops the ring, and a late ready, a second tap or a reconnect never
// greets again. The greeting is an authored line for the phone's time of
// day, names the person only from a safe display name, and picks up a call
// to the same chat that just ended. A computer that predates it gets no
// greeting and answers with its first live state.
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
          // A live state before greeting-ready doesn't answer a call that
          // sent a greeting: only greeting-ready does, with begin.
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
        // Nothing the person said while it rang was sent; the ring stops
        // before the microphone opens, and no connected chirp plays.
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
      // The next call is a new attempt with a different line.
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
        // Not a custom Bot's ID: never listed.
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
        // Reset, and the Bot archived: the next read names neither.
        identity = <String, Object?>{};
        customBots = [];
        computer.pushChannel('bots:changed');
        await until(() => glyph() == null);
        expect(link.connection.orchestratorName, isNull);
        expect(link.connection.customBots, isEmpty);
        // An older computer names none: what the phone shows stands.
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
        // Loading, then refused (the test HTTP client answers 400): the
        // surface's own mark both times, never a broken image.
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
      // A 1x1 PNG.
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
        // Bytes that don't decode draw the default mark, still round.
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
      // The product mark, for a chat without a Bot.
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
      // A Bot strip face whose picture hasn't loaded keeps the avatar's
      // circle and size, so nothing moves or changes shape when it arrives.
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
      expect(tester.takeException(), isNull);
    });
  });

  group('Computer connect overview against a newer desktop', () {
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
        expect(await rosterError(35, broken), update);
      },
    );

    test('an unreadable roster from a checked desktop says so', () async {
      expect(await rosterError(34, broken), unreadable);
      expect(await rosterError(7, broken), unreadable);
    });

    test('a refusal from a newer desktop keeps its own message', () async {
      final error = await rosterError(
        35,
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

        // The agent's tool steps collapse behind one summary row until it is
        // expanded.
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
        // Reset on the computer: the chat shows the default mark without
        // being opened again.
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

      // CAN-8100: the desktop's own question tool asks through a pending
      // question record, like the provider's AskUserQuestion. The card
      // answers it once, and its transcript call is a question row.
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
        // The turn waits on the question, so the screen never settles.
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

        // The desktop settles the record; the card leaves.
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
}
