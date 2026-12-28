import { createRemoteHttpServer } from "./server.js";

if (process.env.NODE_ENV === "production") {
  throw new Error("The remote MCP server is development-only until OAuth is implemented.");
}

const bearerToken = process.env.MCP_DEV_BEARER_TOKEN;
const githubToken = process.env.GITHUB_TOKEN;
if (!bearerToken || !githubToken) {
  throw new Error("Set MCP_DEV_BEARER_TOKEN and GITHUB_TOKEN to run the remote development server.");
}

const host = process.env.MCP_HOST ?? "127.0.0.1";
const port = Number(process.env.MCP_PORT ?? "3000");
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  throw new Error("MCP_PORT must be an integer from 1 to 65535.");
}

const server = createRemoteHttpServer({ bearerToken, githubToken });
server.listen(port, host, () => {
  console.error(`Development MCP HTTP server listening on http://${host}:${port}/mcp`);
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => server.close());
}
