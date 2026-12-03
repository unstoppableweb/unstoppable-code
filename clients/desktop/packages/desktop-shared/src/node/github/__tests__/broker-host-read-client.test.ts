// CAN-4109: broker-host types the shared reads' client as GitHubReadClient,
// which the daemon's GraphQL-only client implements. That holds only while
// every read uses its client for POST /graphql alone, so a read that reached
// for another client method or route fails here first.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isGitHubQueryDocument } from '@canopy/core-runtime/node/github/daemon-github-broker';
import { GITHUB_PULL_REQUEST_READ_DOCUMENTS } from '../github-pr-read-model';
import { GITHUB_MERGE_QUEUE_READ_DOCUMENT } from '../merge-queue-read-model';

const READS = [
  'github-pr-read-model.ts',
  'pull-requests.ts',
  'merge-queue-read-model.ts',
];

function code(file: string): string {
  return readFileSync(join(__dirname, '..', file), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
}

describe('the shared pull request reads use their client only for GraphQL (CAN-4109)', () => {
  it.each(READS)('%s calls nothing but request on its client', (file) => {
    const source = code(file);
    const uses = [...source.matchAll(/\boctokit\s*(\.\s*\w+|\[)/g)].map(
      ([, member]) => member?.replace(/\s/g, ''),
    );
    expect(new Set(uses)).toEqual(
      new Set(uses.length === 0 ? [] : ['.request']),
    );
  });

  it.each(READS)('%s sends every request to POST /graphql', (file) => {
    const source = code(file);
    const calls = [...source.matchAll(/\boctokit\.request\(\s*(\w+)\s*,/g)];
    for (const [, argument] of calls) expect(argument).toBe('route');
    const routes = [
      ...source.matchAll(/const route: string = '([^']*)';/g),
    ].map(([, route]) => route);
    expect(routes).toHaveLength(calls.length);
    expect(new Set(routes)).toEqual(
      new Set(calls.length === 0 ? [] : ['POST /graphql']),
    );
  });

  it('lists every query the pull request and merge queue reads define', () => {
    expect(
      new Set(code('github-pr-read-model.ts').match(/\b[A-Z_]+_QUERY\b/g)),
    ).toEqual(
      new Set([
        'PULL_REQUEST_STATUS_QUERY',
        'PULL_REQUEST_LIST_QUERY',
        'CHECK_CONTEXTS_PAGE_QUERY',
        'REVIEW_THREADS_PAGE_QUERY',
      ]),
    );
    expect(
      new Set(code('merge-queue-read-model.ts').match(/\b[A-Z_]+_QUERY\b/g)),
    ).toEqual(new Set(['MERGE_QUEUE_QUERY']));
    const listed = new Set([
      ...GITHUB_PULL_REQUEST_READ_DOCUMENTS.get,
      ...GITHUB_PULL_REQUEST_READ_DOCUMENTS.list,
    ]);
    expect(listed.size).toBe(4);
    expect(GITHUB_PULL_REQUEST_READ_DOCUMENTS.get[0]).not.toBe(
      GITHUB_PULL_REQUEST_READ_DOCUMENTS.list[0],
    );
    for (const document of [...listed, GITHUB_MERGE_QUEUE_READ_DOCUMENT])
      expect(isGitHubQueryDocument(document)).toBe(true);
  });

  it('covers the reads the daemon serves', () => {
    const calls = READS.flatMap((file) => [
      ...code(file).matchAll(/\boctokit\.request\(/g),
    ]);
    expect(calls).toHaveLength(4);
  });
});
