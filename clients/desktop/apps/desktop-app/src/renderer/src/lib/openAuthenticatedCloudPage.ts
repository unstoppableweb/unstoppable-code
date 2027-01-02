export function openAuthenticatedCloudPage(path: string): void {
  const openUnauthenticated = (): void => {
    void window.api
      .getCanopyCloudBaseUrl()
      .then((base) => {
        if (!base) return;
        void window.api.browser
          .openExternal({ url: `${base}${path}` })
          .catch(() => {});
      })
      .catch(() => {});
  };

  try {
    void window.api.openAuthenticatedCloudPage(path).catch(openUnauthenticated);
  } catch {
    openUnauthenticated();
  }
}

export async function openAuthenticatedCloudPageReported(
  path: string,
): Promise<boolean> {
  try {
    return await window.api.openAuthenticatedCloudPage(path);
  } catch {
    return false;
  }
}

export function openAuthenticatedCloudUrl(
  url: string,
  openOther: () => void,
): void {
  void window.api
    .getCanopyCloudBaseUrl()
    .then((base) => {
      const prefix = base ? base.replace(/\/+$/, '') : '';
      const path =
        prefix && url.startsWith(prefix) ? url.slice(prefix.length) : '';
      if (
        path.startsWith('/') &&
        !path.startsWith('//') &&
        !path.startsWith('/\\')
      ) {
        openAuthenticatedCloudPage(path);
        return;
      }
      openOther();
    })
    .catch(openOther);
}
