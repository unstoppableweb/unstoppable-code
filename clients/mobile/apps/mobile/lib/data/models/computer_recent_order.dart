typedef ComputerRecentOrderKey = ({int? activityAt, bool needsYou});

typedef ComputerRecentOrder =
    List<int> Function({
      required List<List<ComputerRecentOrderKey>> computers,
      required int limit,
    });
