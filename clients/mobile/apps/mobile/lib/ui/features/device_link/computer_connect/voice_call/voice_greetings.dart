library;

const voiceGreetingCatalogVersion = 1;

const voiceGreetingReturnWindow = Duration(minutes: 20);

enum VoiceDayPart { morning, afternoon, evening, lateNight }

VoiceDayPart voiceDayPart(int hour) => switch (hour) {
  >= 5 && < 12 => VoiceDayPart.morning,
  >= 12 && < 17 => VoiceDayPart.afternoon,
  >= 17 && < 22 => VoiceDayPart.evening,
  _ => VoiceDayPart.lateNight,
};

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

String selectVoiceGreeting({
  required DateTime localNow,
  required int answered,
  required bool returning,
  String? firstName,
}) {
  final pool = returning
      ? _returning
      : [..._dayPart(voiceDayPart(localNow.hour)), ..._neutral];
  final day =
      DateTime.utc(
        localNow.year,
        localNow.month,
        localNow.day,
      ).millisecondsSinceEpoch ~/
      Duration.millisecondsPerDay;
  final count = answered < 0 ? 0 : answered;
  final step = const [
    7,
    11,
    13,
    17,
  ].firstWhere((prime) => pool.length % prime != 0);
  final index = (day * 5 + count * step) % pool.length;
  if (firstName != null && count % 3 == 0) {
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

String? voiceGreetingFirstName(String? displayName, {required bool guest}) {
  if (guest || displayName == null) return null;
  final words = displayName.trim().split(RegExp(r'\s+'));
  if (words.length < 2 || !words.every(_latinWord.hasMatch)) return null;
  final first = words.first;
  final letters = _letter.allMatches(first).length;
  if (letters < 2 || first.length > 20) return null;
  return first;
}

final class VoiceGreetingMemory {
  VoiceGreetingMemory({String? Function()? firstName})
    : _firstName = firstName ?? (() => null);

  final String? Function() _firstName;
  int _answered = 0;
  final _lastEnded = <String, int>{};

  static const _chats = 32;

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

  void answered() => _answered++;

  void ended({required String chatKey, required int nowMs}) {
    _lastEnded
      ..remove(chatKey)
      ..[chatKey] = nowMs;
    if (_lastEnded.length > _chats) _lastEnded.remove(_lastEnded.keys.first);
  }
}
