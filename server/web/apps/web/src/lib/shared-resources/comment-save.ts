export const commentSave =
  <Args extends unknown[], Result>(
    action: (...args: Args) => Promise<Result>,
  ) =>
  (...args: Args): Promise<Result | { ok: boolean; error: string }> =>
    action(...args).catch(() => ({
      ok: false,
      error:
        "Couldn't confirm that your change was saved. Check the comments before you try again.",
    }));
