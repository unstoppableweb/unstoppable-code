import 'package:mobile/data/protocol/generated/feed.dart';

/// Where a row sits in its day on the Timeline.
typedef FeedRowPlacement = ({
  /// Whether a later row on the same day follows, so the rail continues.
  bool continues,

  /// The next row's day heading, drawn at the end of this row when the next
  /// row starts a new day.
  String? headingAfter,
});

/// The Timeline's day structure for a list of rows.
///
/// A row carries the heading of the day after it, never its own, so a row's
/// content never moves when rows arrive above it: the reader's row keeps its
/// place while new rows land. The first day's heading sits above the rows.
typedef FeedTimelineLayout = ({
  /// The first row's day heading; null without rows.
  String? leadingHeading,

  /// Each row's placement, by id.
  Map<String, FeedRowPlacement> rows,
});

/// Lays out [items] (newest first) by day. Rows whose time can't be read
/// share the day of the row before them.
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

/// `Today`, `Yesterday`, a weekday within the last week, then `Dec 3`, with
/// the year when it isn't this year. An unknown day reads `Earlier`.
String feedDayLabel(DateTime? day, {required DateTime now}) {
  if (day == null) return 'Earlier';
  // Calendar days in UTC, so a daylight-saving change can't shorten one.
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

/// How long until the day labels change: the next local midnight after
/// [now], plus a second so the new day has begun.
Duration untilNextDay(DateTime now) =>
    DateTime(now.year, now.month, now.day + 1).difference(now) +
    const Duration(seconds: 1);
