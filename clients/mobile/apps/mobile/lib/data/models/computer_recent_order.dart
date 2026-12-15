/// A recent row as [ComputerRecentOrder] reads it.
typedef ComputerRecentOrderKey = ({int? activityAt, bool needsYou});

/// Orders flattened Recents indexes: rows that need the person first, then
/// by activity, with a per-computer limit.
typedef ComputerRecentOrder =
    List<int> Function({
      required List<List<ComputerRecentOrderKey>> computers,
      required int limit,
    });
