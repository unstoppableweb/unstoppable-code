export class BrowserScreenshotUnavailableError extends Error {
  constructor(notice = '') {
    super(
      `Couldn't take a screenshot: the page gave no image to capture, usually because it hasn't drawn yet. Wait for it to load (browser.wait_for with loadState "load"), then try again.${notice}`,
    );
    this.name = 'BrowserScreenshotUnavailableError';
  }
}
