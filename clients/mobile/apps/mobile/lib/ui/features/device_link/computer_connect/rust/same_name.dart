T sameName<T extends Enum>(List<T> values, Enum value) =>
    values.byName(value.name);
