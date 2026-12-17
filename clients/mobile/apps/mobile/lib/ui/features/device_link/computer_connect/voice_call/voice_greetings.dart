/// The line a phone's call opens with: chosen on the phone from authored
/// lines, never generated, so it costs no round trip and says nothing the
/// person didn't expect.
///
/// Precedence: a call to the same chat that ended under
/// [voiceGreetingReturnWindow] ago opens with a returning line; otherwise
/// the phone's local hour picks a part of the day (morning 05:00–11:59,
/// afternoon 12:00–16:59, evening 17:00–21:59, late night 22:00–04:59),
/// whose lines share the pool with the neutral ones. Within the pool the
/// local date and the count of answered calls pick the line, so the choice
/// is stable for the same inputs and the next call never repeats it.
library;

/// Bumped when the catalog's lines or the selection change.
const voiceGreetingCatalogVersion = 1;

/// A call to the same chat that ended this recently is picked up again.
const voiceGreetingReturnWindow = Duration(minutes: 20);

enum VoiceDayPart { morning, afternoon, evening, lateNight }

/// The part of the day at local [hour] (0–23).
VoiceDayPart voiceDayPart(int hour) => switch (hour) {
  >= 5 && < 12 => VoiceDayPart.morning,
  >= 12 && < 17 => VoiceDayPart.afternoon,
  >= 17 && < 22 => VoiceDayPart.evening,
  _ => VoiceDayPart.lateNight,
};

/// One authored line, and the same line with `{name}` where a first name
/// reads naturally (null when it doesn't).
typedef VoiceGreetingLine = ({String plain, String? named});

const List<VoiceGreetingLine> _morning = [
  (
    plain: "Good morning. What's on your mind?",
    named: "Good morning, {name}. What's on your mind?",
  ),
  (
    plain: 'Morning! What are we starting with today?',
    named: 'Morning, {name}! What are we starting with today?',
  ),
  (
    plain: "Good morning. What's first on the list?",
    named: "Good morning, {name}. What's first on the list?",
  ),
  (
    plain: 'Morning. Ready when you are.',
    named: 'Morning, {name}. Ready when you are.',
  ),
  (
    plain: 'Good morning. How can I help today?',
    named: 'Good morning, {name}. How can I help today?',
  ),
  (
    plain: "Hey, good morning. What's the plan?",
    named: "Hey {name}, good morning. What's the plan?",
  ),
  (
    plain: 'Morning! What should we tackle first?',
    named: 'Morning, {name}! What should we tackle first?',
  ),
  (plain: "Good morning. I'm here. What do you need?", named: null),
  (
    plain: 'Rise and shine. What are we working on?',
    named: 'Rise and shine, {name}. What are we working on?',
  ),
  (
    plain: "Good morning. Let's get going. Where do we start?",
    named: "Good morning, {name}. Let's get going. Where do we start?",
  ),
];

const List<VoiceGreetingLine> _afternoon = [
  (
    plain: "Good afternoon. What's on your mind?",
    named: "Good afternoon, {name}. What's on your mind?",
  ),
  (
    plain: 'Hey, good afternoon. What are we working on?',
    named: 'Hey {name}, good afternoon. What are we working on?',
  ),
  (
    plain: 'Good afternoon. What can I do for you?',
    named: 'Good afternoon, {name}. What can I do for you?',
  ),
  (
    plain: 'Afternoon. What should we look at?',
    named: 'Afternoon, {name}. What should we look at?',
  ),
  (plain: "Hi there. What's next this afternoon?", named: null),
  (
    plain: 'Good afternoon. Ready when you are.',
    named: 'Good afternoon, {name}. Ready when you are.',
  ),
  (
    plain: 'Afternoon! What are we digging into?',
    named: 'Afternoon, {name}! What are we digging into?',
  ),
  (
    plain: 'Good afternoon. Tell me what you need.',
    named: 'Good afternoon, {name}. Tell me what you need.',
  ),
  (plain: "Hey. What's on the afternoon agenda?", named: null),
  (
    plain: 'Good afternoon. Where should we start?',
    named: 'Good afternoon, {name}. Where should we start?',
  ),
];

const List<VoiceGreetingLine> _evening = [
  (
    plain: "Good evening. What's on your mind?",
    named: "Good evening, {name}. What's on your mind?",
  ),
  (
    plain: 'Evening! What are we working on?',
    named: 'Evening, {name}! What are we working on?',
  ),
  (
    plain: 'Good evening. How can I help?',
    named: 'Good evening, {name}. How can I help?',
  ),
  (
    plain: 'Hey, good evening. What do you need?',
    named: 'Hey {name}, good evening. What do you need?',
  ),
  (
    plain: 'Evening. Ready when you are.',
    named: 'Evening, {name}. Ready when you are.',
  ),
  (
    plain: 'Good evening. What should we look at?',
    named: 'Good evening, {name}. What should we look at?',
  ),
  (plain: "Evening! What's still on your plate?", named: null),
  (
    plain: 'Good evening. Tell me what you need.',
    named: 'Good evening, {name}. Tell me what you need.',
  ),
  (
    plain: 'Hi, good evening. Where should we start?',
    named: 'Hi {name}, good evening. Where should we start?',
  ),
  (plain: 'Evening. What can I take off your hands?', named: null),
];

const List<VoiceGreetingLine> _lateNight = [
  (
    plain: "You're up late. What's on your mind?",
    named: "You're up late, {name}. What's on your mind?",
  ),
  (
    plain: 'Hey, night owl. What are we working on?',
    named: 'Hey {name}, night owl. What are we working on?',
  ),
  (plain: 'Burning the midnight oil? What do you need?', named: null),
  (
    plain: 'Hi. Late one tonight. How can I help?',
    named: 'Hi {name}. Late one tonight. How can I help?',
  ),
  (plain: "Still going? I'm here. What's up?", named: null),
  (
    plain: 'Hey there. What can I do for you tonight?',
    named: 'Hey {name}. What can I do for you tonight?',
  ),
  (plain: "Late night session. What's first?", named: null),
  (
    plain: "Hi. I'm here, even this late. What's up?",
    named: "Hi {name}. I'm here, even this late. What's up?",
  ),
];

const List<VoiceGreetingLine> _neutral = [
  (plain: "Hi, I'm listening.", named: "Hi {name}, I'm listening."),
  (
    plain: 'Hey. What are we working on?',
    named: 'Hey {name}. What are we working on?',
  ),
  (
    plain: "Hi there. What's on your mind?",
    named: "Hi {name}. What's on your mind?",
  ),
  (
    plain: 'Hey. What can I do for you?',
    named: 'Hey {name}. What can I do for you?',
  ),
  (plain: "Hi. Go ahead, I'm listening.", named: null),
  (plain: 'Hey. What do you need?', named: 'Hey {name}. What do you need?'),
  (
    plain: 'Hi. Where should we start?',
    named: 'Hi {name}. Where should we start?',
  ),
  (plain: 'Hello. How can I help?', named: 'Hello, {name}. How can I help?'),
  (plain: "Hey there. What's up?", named: "Hey {name}. What's up?"),
  (plain: 'Hi. Tell me what you need.', named: null),
  (plain: 'Hey. Ready when you are.', named: 'Hey {name}. Ready when you are.'),
  (
    plain: 'Hi. What should we tackle?',
    named: 'Hi {name}. What should we tackle?',
  ),
  (plain: "Hello. What's on the list?", named: null),
  (plain: "Hey. I'm here. What's going on?", named: null),
];

const List<VoiceGreetingLine> _returning = [
  (
    plain: 'Welcome back. Where shall we pick up?',
    named: 'Welcome back, {name}. Where shall we pick up?',
  ),
  (plain: "Hey, you're back. What's next?", named: null),
  (plain: 'Back again. What else can I do?', named: null),
  (
    plain: "Good to hear from you again. What's up?",
    named: "Good to hear from you again, {name}. What's up?",
  ),
  (
    plain: 'Hi again. Where were we?',
    named: 'Hi again, {name}. Where were we?',
  ),
  (
    plain: 'Welcome back. Ready when you are.',
    named: 'Welcome back, {name}. Ready when you are.',
  ),
  (
    plain: 'Hey again. What else do you need?',
    named: 'Hey again, {name}. What else do you need?',
  ),
  (plain: 'Welcome back. What can I help with now?', named: null),
];

/// Every authored line by situation, for tests and the catalog's size.
const Map<String, List<VoiceGreetingLine>> voiceGreetingCatalog = {
  'morning': _morning,
  'afternoon': _afternoon,
  'evening': _evening,
  'lateNight': _lateNight,
  'neutral': _neutral,
  'returning': _returning,
};

List<VoiceGreetingLine> _dayPart(VoiceDayPart part) => switch (part) {
  VoiceDayPart.morning => _morning,
  VoiceDayPart.afternoon => _afternoon,
  VoiceDayPart.evening => _evening,
  VoiceDayPart.lateNight => _lateNight,
};

/// The greeting for one call. [localNow] is the phone's local time;
/// [answered] counts the calls answered this app session, before this one;
/// [returning] says a call to the same chat ended within
/// [voiceGreetingReturnWindow]; [firstName] comes from
/// [voiceGreetingFirstName] and is used on every third answered call.
String selectVoiceGreeting({
  required DateTime localNow,
  required int answered,
  required bool returning,
  String? firstName,
}) {
  final pool = returning
      ? _returning
      : [..._dayPart(voiceDayPart(localNow.hour)), ..._neutral];
  // The local date's day number, so the lines move from day to day.
  final day =
      DateTime.utc(
        localNow.year,
        localNow.month,
        localNow.day,
      ).millisecondsSinceEpoch ~/
      Duration.millisecondsPerDay;
  final count = answered < 0 ? 0 : answered;
  // A step that shares no factor with the pool's size visits every line
  // before any repeats.
  final step = const [
    7,
    11,
    13,
    17,
  ].firstWhere((prime) => pool.length % prime != 0);
  final index = (day * 5 + count * step) % pool.length;
  if (firstName != null && count % 3 == 0) {
    // A call that names the person takes the nearest line with a named
    // form: no run of unnamed lines is as long as the step, so it never
    // lands on the next call's line.
    for (var offset = 0; offset < step; offset++) {
      final named = pool[(index + offset) % pool.length].named;
      if (named != null) return named.replaceFirst('{name}', firstName);
    }
  }
  return pool[index].plain;
}

final _latinWord = RegExp(
  r"^\p{Script=Latin}[\p{Script=Latin}'’-]*$",
  unicode: true,
);
final _letter = RegExp(r'\p{L}', unicode: true);

/// A first name to greet the person by, from the account's display name, or
/// null when it isn't safe to tell. The account has no given name field, so
/// only a display name of two or more Latin-script words qualifies, the
/// first being 2–20 letters: single words (often handles), other scripts
/// (whose order and spacing vary), and anything with digits, `@` or
/// underscores get no name. Never a guest's.
String? voiceGreetingFirstName(String? displayName, {required bool guest}) {
  if (guest || displayName == null) return null;
  final words = displayName.trim().split(RegExp(r'\s+'));
  if (words.length < 2 || !words.every(_latinWord.hasMatch)) return null;
  final first = words.first;
  final letters = _letter.allMatches(first).length;
  if (letters < 2 || first.length > 20) return null;
  return first;
}

/// What voice greetings remember for one account in this app session:
/// how many calls were answered, and when each chat's last answered call
/// ended. Nothing is stored on the device.
final class VoiceGreetingMemory {
  VoiceGreetingMemory({String? Function()? firstName})
    : _firstName = firstName ?? (() => null);

  final String? Function() _firstName;
  int _answered = 0;
  final _lastEnded = <String, int>{};

  /// Chats remembered at most; the oldest goes first.
  static const _chats = 32;

  /// The greeting for a call to [chatKey] starting at [nowMs] (epoch
  /// milliseconds, read in the phone's local time zone).
  String choose({required String chatKey, required int nowMs}) {
    final ended = _lastEnded[chatKey];
    return selectVoiceGreeting(
      localNow: DateTime.fromMillisecondsSinceEpoch(nowMs),
      answered: _answered,
      returning:
          ended != null &&
          nowMs - ended >= 0 &&
          nowMs - ended < voiceGreetingReturnWindow.inMilliseconds,
      firstName: _firstName(),
    );
  }

  /// A call was answered: the next one says something else.
  void answered() => _answered++;

  /// An answered call to [chatKey] ended at [nowMs].
  void ended({required String chatKey, required int nowMs}) {
    _lastEnded
      ..remove(chatKey)
      ..[chatKey] = nowMs;
    if (_lastEnded.length > _chats) _lastEnded.remove(_lastEnded.keys.first);
  }
}
