// Use Node's real Fetch response/body implementation alongside jsdom's DOM.
import { TestEnvironment } from 'jest-environment-jsdom';

export default class WebFetchJsdomEnvironment extends TestEnvironment {
  constructor(config, context) {
    super(config, context);
    Object.assign(this.global, { Response, Headers, Request });
  }
}
