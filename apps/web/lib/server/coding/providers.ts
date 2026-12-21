import type { Provider } from "./git";

/**
 * Opening the merge request after the branch is pushed. Only "create a pull/merge request" endpoints are called;
 * nothing here can merge, approve, change settings or touch secrets.
 *   GitHub  POST /repos/{owner}/{repo}/pulls            (Bearer token; fine-grained token or GitHub App, contents + pull requests)
 *   GitLab  POST /projects/{id}/merge_requests          (PRIVATE-TOKEN; project access token, Developer, write_repository + api)
 *   Gitea   POST /repos/{owner}/{repo}/pulls            (token; the office's own git server)
 *   git     nothing: the branch is pushed and a person opens the request in their own tool
 */
export interface RepoRef {
  provider: Provider;
  fullName: string;
  apiBase?: string | null;
  defaultBranch: string;
  token?: string | null;
}

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export function defaultApiBase(provider: Provider): string | null {
  if (provider === "github") return "https://api.github.com";
  if (provider === "gitlab") return "https://gitlab.com/api/v4";
  return null;
}

export function defaultCloneUrl(provider: Provider, fullName: string, apiBase?: string | null): string | null {
  if (provider === "github") return `https://github.com/${fullName}.git`;
  if (provider === "gitlab") {
    const host = apiBase ? new URL(apiBase).origin : "https://gitlab.com";
    return `${host}/${fullName}.git`;
  }
  return null;
}

export class ProviderError extends Error {}

export async function openMergeRequest(
  r: RepoRef,
  mr: { branch: string; title: string; body: string },
  f: Fetch = fetch,
): Promise<{ url: string | null; number: number | null }> {
  if (r.provider === "git") return { url: null, number: null };
  const base = (r.apiBase ?? defaultApiBase(r.provider) ?? "").replace(/\/+$/, "");
  if (!base) throw new ProviderError("This repository has no API address for opening a merge request");
  if (!r.token) throw new ProviderError("This repository has no token");
  let url: string;
  let headers: Record<string, string>;
  let body: Record<string, unknown>;
  if (r.provider === "gitlab") {
    url = `${base}/projects/${encodeURIComponent(r.fullName)}/merge_requests`;
    headers = { "PRIVATE-TOKEN": r.token };
    body = {
      source_branch: mr.branch,
      target_branch: r.defaultBranch,
      title: mr.title,
      description: mr.body,
      remove_source_branch: false,
    };
  } else {
    const [owner, repo] = r.fullName.split("/");
    url = `${base}/repos/${encodeURIComponent(owner ?? "")}/${encodeURIComponent(repo ?? "")}/pulls`;
    headers =
      r.provider === "github"
        ? { authorization: `Bearer ${r.token}`, accept: "application/vnd.github+json" }
        : { authorization: `token ${r.token}` };
    body = { title: mr.title, head: mr.branch, base: r.defaultBranch, body: mr.body, draft: false };
  }
  const res = await f(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  const j = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    throw new ProviderError(
      `${r.provider} refused the merge request (${res.status}): ${String(j.message ?? "").slice(0, 200)}`,
    );
  }
  return {
    url: (j.html_url ?? j.web_url ?? null) as string | null,
    number: (j.number ?? j.iid ?? null) as number | null,
  };
}
