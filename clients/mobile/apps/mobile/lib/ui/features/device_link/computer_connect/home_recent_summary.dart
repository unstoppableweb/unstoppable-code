import 'package:mobile/ui/core/navigation/home_recent_chats.dart';

/// How many chats that need the person Home lifts into their own cards.
/// More stay in Recent, marked, so a long queue doesn't push Projects away.
const int homeNeedsYouCardsShown = 2;

/// What Home's top shows from one computer's Recents.
typedef HomeRecentSummary = ({
  /// Chats waiting on an answer or an approval, each shown as a card.
  List<HomeRecentChat> needsYou,

  /// Recent rows, without the chats [needsYou] already shows.
  List<HomeRecentChat> recent,

  /// Every chat in Recents that needs the person, including those in rows.
  int needsYouCount,

  /// Every unread chat in Recents.
  int unreadCount,
});

/// Splits [chats] (Recents in their order, needs-you first) into Home's
/// cards and rows. A chat appears once: as a card or as a row.
HomeRecentSummary summarizeHomeRecents(List<HomeRecentChat> chats) {
  final waiting = [
    for (final chat in chats)
      if (chat.attention == RecentChatAttention.awaitingAnswer) chat,
  ];
  final cards = waiting.take(homeNeedsYouCardsShown).toList();
  final carded = {for (final chat in cards) chat.key};
  return (
    needsYou: cards,
    recent: [
      for (final chat in chats)
        if (!carded.contains(chat.key)) chat,
    ].take(homeRecentChatsShown).toList(),
    needsYouCount: waiting.length,
    unreadCount: chats
        .where((chat) => chat.attention == RecentChatAttention.unread)
        .length,
  );
}
