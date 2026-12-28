import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { GithubCodespacesApi, GithubApiError } from "./github-api.js";

const MAX_REQUEST_BYTES = 1_000_000;

export type RemoteServerOptions = {
  bearerToken: string;
  githubToken: string;
  fetch?: typeof fetch;
  production?: boolean;
};

function safeTokenEquals(received: string, expected: string): boolean {
  const receivedBuffer = Buffer.from(received);
  const expectedBuffer = Buffer.from(expected);
  return (
    receivedBuffer.length === expectedBuffer.length &&
    timingSafeEqual(receivedBuffer, expectedBuffer)
  );
}

function sendJson(res: ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(JSON.stringify(data));
}

function sendUnauthorized(res: ServerResponse): void {
  res.writeHead(401, {
    "WWW-Authenticate": 'Bearer realm="github-codespaces-mcp"',
    "Cache-Control": "no-store",
  });
  res.end();
}

function getBearerToken(req: IncomingMessage): string | undefined {
  const authorization = req.headers.authorization;
  const match = authorization?.match(/^Bearer ([^\s]+)$/i);
  return match?.[1];
}

class HttpInputError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const contentType = req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
    if (contentType !== "application/json") {
      reject(new HttpInputError("Content-Type must be application/json.", 415));
      return;
    }

    const contentLength = req.headers["content-length"];
    if (contentLength !== undefined && !/^\d+$/.test(contentLength)) {
      reject(new HttpInputError("Invalid Content-Length header.", 400));
      return;
    }
    if (contentLength !== undefined && Number(contentLength) > MAX_REQUEST_BYTES) {
      reject(new HttpInputError("Request body exceeds the size limit.", 413));
      return;
    }

    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_REQUEST_BYTES) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      if (!tooLarge) chunks.push(chunk);
    });
    req.once("error", (error) => reject(error));
    req.once("end", () => {
      if (tooLarge) {
        reject(new HttpInputError("Request body exceeds the size limit.", 413));
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown);
      } catch {
        reject(new HttpInputError("Request body must contain valid JSON.", 400));
      }
    });
  });
}

function createMcpServer(api: GithubCodespacesApi): McpServer {
  const mcp = new McpServer({ name: "github-codespaces-mcp", version: "0.2.0" });

  mcp.registerTool(
    "github_auth_status",
    {
      description: "Return the GitHub account associated with this authenticated connection.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async () => {
      try {
        const user = await api.getUser();
        return {
          content: [{ type: "text", text: JSON.stringify(user) }],
          structuredContent: user,
        };
      } catch (error) {
        return githubError(error);
      }
    },
  );

  mcp.registerTool(
    "list_codespaces",
    {
      description: "List Codespaces accessible to the authenticated GitHub account.",
      inputSchema: { limit: z.number().int().min(1).max(100).default(30) },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ limit }) => {
      try {
        const codespaces = await api.listCodespaces(limit);
        return {
          content: [{ type: "text", text: JSON.stringify(codespaces, null, 2) }],
          structuredContent: { codespaces },
        };
      } catch (error) {
        return githubError(error);
      }
    },
  );

  mcp.registerTool(
    "get_codespace",
    {
      description: "Get the current state of a Codespace accessible to the authenticated account.",
      inputSchema: { codespace: z.string().min(1).max(128) },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ codespace }) => {
      try {
        const result = await api.getCodespace(codespace);
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          structuredContent: result,
        };
      } catch (error) {
        return githubError(error);
      }
    },
  );

  return mcp;
}

function githubError(error: unknown) {
  const message =
    error instanceof GithubApiError || error instanceof Error
      ? error.message
      : "Unexpected GitHub API failure.";
  return { content: [{ type: "text" as const, text: message }], isError: true };
}

async function handleMcpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  options: RemoteServerOptions,
): Promise<void> {
  const receivedToken = getBearerToken(req);
  if (!receivedToken || !safeTokenEquals(receivedToken, options.bearerToken)) {
    req.resume();
    sendUnauthorized(res);
    return;
  }

  if (req.method !== "POST") {
    req.resume();
    res.writeHead(405, { Allow: "POST", "Cache-Control": "no-store" });
    res.end();
    return;
  }

  let parsedBody: unknown;
  try {
    parsedBody = await readJsonBody(req);
  } catch (error) {
    if (error instanceof HttpInputError) {
      sendJson(res, error.status, { error: error.message });
    } else {
      sendJson(res, 400, { error: "Could not read request body." });
    }
    return;
  }

  const mcp = createMcpServer(new GithubCodespacesApi(options.githubToken, options.fetch));
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.once("close", () => {
    void transport.close();
    void mcp.close();
  });

  try {
    await mcp.connect(transport);
    await transport.handleRequest(req, res, parsedBody);
  } catch {
    if (!res.headersSent) sendJson(res, 500, { error: "MCP request failed." });
    else res.destroy();
  }
}

export function createRemoteHttpServer(options: RemoteServerOptions): Server {
  if (!options.bearerToken || !options.githubToken) {
    throw new Error("MCP bearer and GitHub tokens are required.");
  }
  if (options.production || process.env.NODE_ENV === "production") {
    throw new Error(
      "Production remote authentication is not implemented. Refusing to start the development bearer-token server.",
    );
  }

  const server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    if (path === "/healthz" && req.method === "GET") {
      sendJson(res, 200, { status: "ok" });
      return;
    }
    if (path === "/readyz" && req.method === "GET") {
      sendJson(res, 200, { status: "ready", mode: "development-only" });
      return;
    }
    if (path !== "/mcp") {
      sendJson(res, 404, { error: "Not found." });
      return;
    }
    void handleMcpRequest(req, res, options);
  });
  server.requestTimeout = 20_000;
  server.headersTimeout = 10_000;
  return server;
}

