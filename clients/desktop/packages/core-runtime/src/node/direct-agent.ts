import { Agent as HttpAgent } from 'node:http';
import { Agent as HttpsAgent } from 'node:https';

const directHttp = new HttpAgent({
  keepAlive: true,
  scheduling: 'lifo',
  timeout: 5000,
});
const directHttps = new HttpsAgent({
  keepAlive: true,
  scheduling: 'lifo',
  timeout: 5000,
});

export function directAgentFor(url: URL): HttpAgent {
  return url.protocol === 'https:' ? directHttps : directHttp;
}
