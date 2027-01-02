import { LINEAR_ISSUE_SEARCH_QUERY_MAX_LENGTH } from '../reference-previews';

const LINK_MAX_LENGTH = 16_384;

export function compactIssueLinkQuery(value: string): string {
  const text = value.trim();
  if (
    text.length <= LINEAR_ISSUE_SEARCH_QUERY_MAX_LENGTH ||
    text.length > LINK_MAX_LENGTH ||
    !/^https?:\/\/\S+$/i.test(text) ||
    !URL.canParse(text)
  )
    return value;
  const url = new URL(text);
  const selected = url.searchParams.get('selectedIssue');
  url.hash = '';
  url.search =
    selected === null
      ? ''
      : new URLSearchParams({ selectedIssue: selected }).toString();
  return url.href;
}
