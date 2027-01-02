export interface GitHubPullRequestOctokit {
  repos: {
    get(params: { owner: string; repo: string }): Promise<{
      data: {
        allow_merge_commit?: boolean;
        allow_squash_merge?: boolean;
        allow_rebase_merge?: boolean;
      };
    }>;
    getBranch(params: {
      owner: string;
      repo: string;
      branch: string;
    }): Promise<{ data: { name: string; commit: { sha: string } } }>;
  };
  pulls: {
    get(params: { owner: string; repo: string; pull_number: number }): Promise<{
      data: {
        merged: boolean;
        merge_commit_sha?: string | null;
        state: string;
        head: { sha: string };
        mergeable_state?: string | null;
      };
    }>;
    merge(params: {
      owner: string;
      repo: string;
      pull_number: number;
      merge_method?: 'merge' | 'squash' | 'rebase';
      sha?: string;
    }): Promise<{
      data: { merged: boolean; message?: string | null; sha?: string | null };
    }>;
    create(params: {
      owner: string;
      repo: string;
      title: string;
      body: string;
      head: string;
      base: string;
      draft: boolean;
    }): Promise<{ data: { number: number; html_url: string } }>;
    update(params: {
      owner: string;
      repo: string;
      pull_number: number;
      title?: string;
      body?: string;
      base?: string;
      state?: 'closed' | 'open';
    }): Promise<{ data: { html_url: string } }>;
    list(params: {
      owner: string;
      repo: string;
      head: string;
      state: 'open';
      per_page: number;
    }): Promise<{ data: readonly { number: number; html_url: string }[] }>;
    requestReviewers(params: {
      owner: string;
      repo: string;
      pull_number: number;
      reviewers?: string[];
    }): Promise<{ data: { number: number; html_url: string } }>;
  };
  issues: {
    setLabels(params: {
      owner: string;
      repo: string;
      issue_number: number;
      labels?: string[];
    }): Promise<{ data: unknown }>;
  };
  graphql(query: string, variables: Record<string, unknown>): Promise<unknown>;
}

export interface GitHubClient {
  enqueue<T>(
    fn: (octokit: GitHubPullRequestOctokit) => Promise<T>,
    priority?: 'high' | 'normal',
    options?: {
      operation?: 'read' | 'mutation';
      idempotency?: 'safe' | 'unsafe';
      resource?: 'core' | 'graphql';
      signal?: AbortSignal;
    },
  ): Promise<T>;
}
