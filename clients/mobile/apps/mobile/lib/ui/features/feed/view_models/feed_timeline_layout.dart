import 'package:mobile/data/protocol/generated/feed.dart';

typedef FeedRowPlacement = ({bool continues, String? headingAfter});

typedef FeedTimelineLayout = ({
  String? leadingHeading,

  Map<String, FeedRowPlacement> rows,
});

FeedTimelineLayout layoutFeedTimeline(
  List<FeedItem> items, {
  required DateTime now,
}) {
  final days = <DateTime?>[];
  DateTime? previous;
  for (final item in items) {
    final at = DateTime.tryParse(item.occurredAt)?.toLocal();
    final day = at == null ? previous : DateTime(at.year, at.month, at.day);
    days.add(day);
    previous = day;
  }
  return (
    leadingHeading: items.isEmpty ? null : feedDayLabel(days.first, now: now),
    rows: {
      for (var i = 0; i < items.length; i++)
        items[i].id: (
          continues: i + 1 < items.length && days[i + 1] == days[i],
          headingAfter: i + 1 < items.length && days[i + 1] != days[i]
              ? feedDayLabel(days[i + 1], now: now)
              : null,
        ),
    },
  );
}

const _weekdays = [
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
  'Sunday',
];

const _months = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];

String feedDayLabel(DateTime? day, {required DateTime now}) {
  if (day == null) return 'Earlier';
  final days = DateTime.utc(
    now.year,
    now.month,
    now.day,
  ).difference(DateTime.utc(day.year, day.month, day.day)).inDays;
  if (days <= 0) return 'Today';
  if (days == 1) return 'Yesterday';
  if (days < 7) return _weekdays[day.weekday - 1];
  final date = '${_months[day.month - 1]} ${day.day}';
  return day.year == now.year ? date : '$date, ${day.year}';
}

Duration untilNextDay(DateTime now) =>
    DateTime(now.year, now.month, now.day + 1).difference(now) +
    const Duration(seconds: 1);
