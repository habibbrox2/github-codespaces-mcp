export type GithubUser = {
  id: number;
  login: string;
};

export type GithubCodespace = {
  name: string;
  display_name: string | null;
  state: string;
  repository: {
    full_name: string;
  };
  git_status?: {
    ref?: string;
  };
  last_used_at?: string;
};

export type GithubCodespaceSummary = {
  name: string;
  displayName: string | null;
  repository: string;
  state: string;
  ref: string | null;
  lastUsedAt: string | null;
};

export class GithubApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryAfter: string | null = null,
  ) {
    super(message);
    this.name = "GithubApiError";
  }
}

type Fetch = typeof fetch;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function githubGet<T>(token: string, path: string, fetcher: Fetch): Promise<T> {
  const response = await fetcher(new URL(path, "https://api.github.com"), {
    method: "GET",
    redirect: "error",
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "github-codespaces-mcp",
    },
    signal: AbortSignal.timeout(10_000),
  });

  if (!response.ok) {
    const retryAfter = response.headers.get("retry-after");
    const rateLimited =
      response.status === 429 ||
      (response.status === 403 &&
        (retryAfter !== null || response.headers.get("x-ratelimit-remaining") === "0"));
    await response.body?.cancel();
    throw new GithubApiError(
      rateLimited
        ? "GitHub rate limit reached. Retry after the indicated delay."
        : response.status === 401
        ? "GitHub authorization expired or was revoked. Reconnect your GitHub account."
        : response.status === 403
          ? "GitHub denied access. Check the Codespaces permission and account policy."
          : response.status === 404
            ? "GitHub resource was not found or is not accessible to this account."
            : `GitHub API request failed with status ${response.status}.`,
      response.status,
      retryAfter,
    );
  }

  try {
    return (await response.json()) as T;
  } catch {
    throw new Error("GitHub API returned an invalid JSON response.");
  }
}

export class GithubCodespacesApi {
  constructor(
    private readonly token: string,
    private readonly fetcher: Fetch = fetch,
  ) {
    if (!token.trim()) throw new Error("A GitHub access token is required.");
  }

  async getUser(): Promise<GithubUser> {
    const user: unknown = await githubGet(this.token, "/user", this.fetcher);
    if (
      !isRecord(user) ||
      !Number.isSafeInteger(user.id) ||
      typeof user.login !== "string"
    ) {
      throw new Error("GitHub API returned an invalid user profile.");
    }
    return { id: user.id as number, login: user.login };
  }

  async listCodespaces(perPage = 30): Promise<GithubCodespaceSummary[]> {
    if (!Number.isInteger(perPage) || perPage < 1 || perPage > 100) {
      throw new Error("perPage must be an integer from 1 to 100.");
    }

    const payload: unknown = await githubGet(
      this.token,
      `/user/codespaces?per_page=${perPage}`,
      this.fetcher,
    );
    const entries = Array.isArray(payload)
      ? payload
      : isRecord(payload) && Array.isArray(payload.codespaces)
        ? payload.codespaces
        : undefined;
    if (!entries) throw new Error("GitHub API returned an invalid Codespaces list.");
    return entries.map((entry) => this.summarizeCodespace(entry));
  }

  async getCodespace(name: string): Promise<GithubCodespaceSummary> {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9-]*$/.test(name)) {
      throw new Error("Invalid Codespace name.");
    }
    const payload: unknown = await githubGet(
      this.token,
      `/user/codespaces/${encodeURIComponent(name)}`,
      this.fetcher,
    );
    return this.summarizeCodespace(
      isRecord(payload) && "codespace" in payload ? payload.codespace : payload,
    );
  }

  private summarizeCodespace(value: unknown): GithubCodespaceSummary {
    if (
      !isRecord(value) ||
      typeof value.name !== "string" ||
      typeof value.state !== "string" ||
      !isRecord(value.repository) ||
      typeof value.repository.full_name !== "string"
    ) {
      throw new Error("GitHub API returned an invalid Codespace record.");
    }

    const gitStatus = isRecord(value.git_status) ? value.git_status : undefined;
    return {
      name: value.name,
      displayName: typeof value.display_name === "string" ? value.display_name : null,
      repository: value.repository.full_name,
      state: value.state,
      ref: typeof gitStatus?.ref === "string" ? gitStatus.ref : null,
      lastUsedAt: typeof value.last_used_at === "string" ? value.last_used_at : null,
    };
  }
}
