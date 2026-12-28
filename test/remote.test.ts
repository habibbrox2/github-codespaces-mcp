import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { GithubCodespacesApi, GithubApiError } from "../src/remote/github-api.js";
import { createRemoteHttpServer } from "../src/remote/server.js";

const bearerToken = "test-mcp-bearer-token";
const githubToken = "test-github-token";

function jsonResponse(body: unknown, status = 200, headers?: HeadersInit): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

test("GitHub API adapter returns only bounded Codespace summaries", async () => {
  const api = new GithubCodespacesApi(githubToken, async (input, init) => {
    assert.equal(new URL(String(input)).pathname, "/user/codespaces");
    assert.equal(new URL(String(input)).searchParams.get("per_page"), "10");
    assert.equal(new Headers(init?.headers).get("Authorization"), `Bearer ${githubToken}`);
    return jsonResponse({
      codespaces: [
        {
          name: "quiet-water",
          display_name: "Dev",
          state: "Available",
          repository: { full_name: "owner/repo" },
          git_status: { ref: "main" },
          last_used_at: "2026-12-28T00:00:00Z",
          temp_clone_token: "must-not-be-returned",
        },
      ],
    });
  });

  assert.deepEqual(await api.listCodespaces(10), [
    {
      name: "quiet-water",
      displayName: "Dev",
      repository: "owner/repo",
      state: "Available",
      ref: "main",
      lastUsedAt: "2026-12-28T00:00:00Z",
    },
  ]);
  await assert.rejects(() => api.listCodespaces(101));
});

test("GitHub API errors are normalized without leaking response bodies", async () => {
  const api = new GithubCodespacesApi(
    githubToken,
    async () => new Response("private upstream detail", { status: 403 }),
  );
  await assert.rejects(api.getUser(), (error: unknown) => {
    assert.ok(error instanceof GithubApiError);
    assert.equal(error.status, 403);
    assert.doesNotMatch(error.message, /private upstream detail/);
    return true;
  });
});

test("GitHub rate-limit responses preserve the retry delay without exposing upstream bodies", async () => {
  const api = new GithubCodespacesApi(
    githubToken,
    async () =>
      new Response("private rate-limit detail", {
        status: 403,
        headers: { "X-RateLimit-Remaining": "0", "Retry-After": "30" },
      }),
  );
  await assert.rejects(api.getUser(), (error: unknown) => {
    assert.ok(error instanceof GithubApiError);
    assert.equal(error.message, "GitHub rate limit reached. Retry after the indicated delay.");
    assert.equal(error.retryAfter, "30");
    return true;
  });
});

test("remote MCP endpoint requires its bearer and serves health without credentials", async (t) => {
  const server = createRemoteHttpServer({
    bearerToken,
    githubToken,
    fetch: async (input) => {
      assert.equal(new URL(String(input)).pathname, "/user");
      return jsonResponse({ id: 123, login: "octocat" });
    },
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const health = await fetch(`${baseUrl}/healthz`);
  assert.equal(health.status, 200);

  const unauthorized = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test-client", version: "1.0.0" },
      },
    }),
  });
  assert.equal(unauthorized.status, 401);

  const authorized = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${bearerToken}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-06-18",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test-client", version: "1.0.0" },
      },
    }),
  });
  assert.equal(authorized.status, 200);
  const body = await authorized.text();
  const data = body.match(/^data: (.+)$/m)?.[1];
  assert.ok(data, "initialize response should contain an MCP SSE data event");
  const response = JSON.parse(data);
  assert.equal(response.result.serverInfo.name, "github-codespaces-mcp");

  const toolsResponse = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${bearerToken}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-06-18",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
  });
  assert.equal(toolsResponse.status, 200);
  const toolsBody = await toolsResponse.text();
  const toolsData = toolsBody.match(/^data: (.+)$/m)?.[1];
  assert.ok(toolsData, "tools/list response should contain an MCP SSE data event");
  const toolsResult = JSON.parse(toolsData);
  assert.deepEqual(
    toolsResult.result.tools.map((tool: { name: string }) => tool.name).sort(),
    ["get_codespace", "github_auth_status", "list_codespaces"],
  );

  const statusResponse = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${bearerToken}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-06-18",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "github_auth_status", arguments: {} },
    }),
  });
  assert.equal(statusResponse.status, 200);
  const statusBody = await statusResponse.text();
  const statusData = statusBody.match(/^data: (.+)$/m)?.[1];
  assert.ok(statusData, "tool response should contain an MCP SSE data event");
  assert.deepEqual(JSON.parse(statusData).result.structuredContent, {
    id: 123,
    login: "octocat",
  });

  const oversizedResponse = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${bearerToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ content: "x".repeat(1_000_001) }),
  });
  assert.equal(oversizedResponse.status, 413);
});

test("production mode refuses the development-only bearer server", () => {
  assert.throws(
    () => createRemoteHttpServer({ bearerToken, githubToken, production: true }),
    /Production remote authentication is not implemented/,
  );

  const previousNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  try {
    assert.throws(
      () => createRemoteHttpServer({ bearerToken, githubToken }),
      /Production remote authentication is not implemented/,
    );
  } finally {
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
  }
});
