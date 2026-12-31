import { getScenario, recordScenarioActivity } from '../control-plane.mjs';

const ROUTE = /^\/jira\/([a-z0-9-]+\.atlassian\.net)\/rest\/api\/3\/(.+)$/;
const ISO_EPOCH = '1970-01-01T00:00:00.000Z';

function jsonResponse(response, status, body, headers = {}) {
  response.writeHead(status, {
    'content-type': 'application/json;charset=UTF-8',
    ...headers,
  });
  response.end(JSON.stringify(body));
}

function errorResponse(response, status, message, headers) {
  jsonResponse(
    response,
    status,
    { errorMessages: [message], errors: {} },
    headers,
  );
}

function basicCredentials(request) {
  const match = /^Basic\s+(\S+)$/i.exec(request.headers.authorization ?? '');
  if (!match) return null;
  const decoded = Buffer.from(match[1], 'base64').toString('utf8');
  const separator = decoded.indexOf(':');
  return separator === -1
    ? null
    : {
        email: decoded.slice(0, separator),
        token: decoded.slice(separator + 1),
      };
}

function person(value) {
  return value
    ? {
        accountId: value.accountId ?? 'mock-account',
        displayName: value.displayName ?? 'Mock User',
        ...(value.emailAddress ? { emailAddress: value.emailAddress } : {}),
      }
    : null;
}

function issueDescription(description) {
  if (typeof description !== 'string') return description ?? null;
  return {
    type: 'doc',
    version: 1,
    content: description.split('\n\n').map((text) => ({
      type: 'paragraph',
      content: [{ type: 'text', text }],
    })),
  };
}

function buildIssue(issue, site, siteName) {
  const [projectKey] = issue.key.split('-');
  const status = issue.status ?? { name: 'To Do', category: 'new' };
  return {
    id: String(issue.id),
    key: issue.key,
    self: `https://${siteName}/rest/api/3/issue/${issue.id}`,
    fields: {
      summary: issue.summary,
      description: issueDescription(issue.description),
      status: {
        name: status.name,
        statusCategory: { key: status.category },
      },
      resolution: issue.resolution ? { name: issue.resolution } : null,
      priority: issue.priority ? { name: issue.priority } : null,
      assignee: person(issue.assignee),
      creator: person(issue.creator),
      project: {
        key: projectKey,
        name:
          site.projects?.find(({ key }) => key === projectKey)?.name ??
          projectKey,
      },
      parent: issue.parent ? { key: issue.parent } : undefined,
      labels: issue.labels ?? [],
      duedate: issue.dueDate ?? null,
      created: issue.createdAt ?? ISO_EPOCH,
      updated: issue.updatedAt ?? ISO_EPOCH,
    },
  };
}

function findIssue(site, key) {
  return (site.issues ?? []).find(
    (issue) => issue.key === key || issue.previousKeys?.includes(key),
  );
}

function searchIssues(site, jql) {
  const terms = Array.from(jql.matchAll(/text ~ "([^"*]+)\*?"/g), ([, term]) =>
    term.toLowerCase(),
  );
  return (site.issues ?? []).filter((issue) => {
    const words = issue.summary.toLowerCase().split(/[^\p{L}\p{M}\p{N}]+/u);
    return terms.every((term) => words.some((word) => word.startsWith(term)));
  });
}

function answer(response, site, siteName, path, url) {
  if (path === 'myself') {
    return jsonResponse(response, 200, person(site.account ?? {}));
  }
  if (path === 'serverInfo') {
    return jsonResponse(response, 200, {
      baseUrl: `https://${siteName}`,
      displayUrl: `https://${site.linkHost ?? siteName}`,
      deploymentType: 'Cloud',
    });
  }
  if (path === 'project/search') {
    const projects = site.projects ?? [];
    const startAt = Number(url.searchParams.get('startAt') ?? 0);
    const maxResults = Number(url.searchParams.get('maxResults') ?? 50);
    const values = projects.slice(startAt, startAt + maxResults);
    return jsonResponse(response, 200, {
      startAt,
      maxResults,
      total: projects.length,
      isLast: startAt + values.length >= projects.length,
      values,
    });
  }
  if (path === 'search/jql') {
    return jsonResponse(response, 200, {
      isLast: true,
      issues: searchIssues(site, url.searchParams.get('jql') ?? '').map(
        (issue) => buildIssue(issue, site, siteName),
      ),
    });
  }
  const issuePath = /^issue\/([A-Z0-9_]+-\d+)(\/remotelink)?$/i.exec(path);
  const issue = issuePath ? findIssue(site, issuePath[1]) : undefined;
  if (!issue) {
    return errorResponse(
      response,
      404,
      'Issue does not exist or you do not have permission to see it.',
    );
  }
  return jsonResponse(
    response,
    200,
    issuePath[2]
      ? (issue.remoteLinks ?? []).map(({ application, ...object }, index) => ({
          id: index + 1,
          application: application ? { name: application } : {},
          object,
        }))
      : buildIssue(issue, site, siteName),
  );
}

export async function handleJiraRequest(request, response, url) {
  const match = ROUTE.exec(url.pathname);
  if (!match || request.method !== 'GET') return false;
  const [, siteName, path] = match;
  const credentials = basicCredentials(request);
  const key = credentials?.token;
  recordScenarioActivity(key, `jira:${siteName}:${path}`);
  const site = getScenario(key).jira?.sites?.[siteName];

  if (site?.failure === 'unreachable') {
    errorResponse(response, 503, 'Service unavailable.');
  } else if (site?.failure === 'rate-limited') {
    errorResponse(response, 429, 'Rate limit exceeded.', {
      'retry-after': '1',
    });
  } else if (site?.failure === 'forbidden') {
    errorResponse(response, 403, 'Forbidden.');
  } else if (
    !site ||
    site.failure === 'unauthorized' ||
    (site.email !== undefined && site.email !== credentials.email)
  ) {
    errorResponse(
      response,
      401,
      'Client must be authenticated to access this resource.',
      { 'x-seraph-loginreason': 'AUTHENTICATED_FAILED' },
    );
  } else {
    answer(response, site, siteName, path, url);
  }
  return true;
}
