# GitHub Codespaces MCP server

A local TypeScript MCP server for inspecting Codespaces, running commands over `gh codespace ssh`, and forwarding a Codespace port to localhost for a live web preview.

The remote multi-user target architecture, requirements, flows, tool contracts, security model, and phased rollout are documented in [SPECIFICATION.md](SPECIFICATION.md). A ready-to-use coding-agent prompt is in [AI_IMPLEMENTATION_PROMPT.md](AI_IMPLEMENTATION_PROMPT.md).

## Remote HTTP development spike

An initial **development-only** Streamable HTTP endpoint is available separately from the local stdio server. It currently offers `github_auth_status`, `list_codespaces`, and `get_codespace`.

```sh
MCP_DEV_BEARER_TOKEN='a-long-random-local-only-secret' \
GITHUB_TOKEN='your-development-github-token' \
npm run start:remote:dev
```

The MCP endpoint is `http://127.0.0.1:3000/mcp`; health checks are `/healthz` and `/readyz`. Send the development bearer in the `Authorization: Bearer ...` header. Do not deploy this mode or use a real user's token on a shared host: it has one static development credential and is not a multi-user OAuth implementation. The process refuses to start in production mode. The hosted service remains blocked on implementing production OAuth/token storage and proving a Codespaces command-execution adapter.

## Requirements

- Node.js 20 or newer
- GitHub CLI (`gh`) installed and authenticated with access to the Codespaces
- A running Codespace and an app listening on the port to preview

Install and build:

```sh
npm install
npm run build
npm test
```

## MCP client configuration

Add this server to your MCP client's configuration, replacing the path with the absolute path to this directory:

```json
{
  "mcpServers": {
    "github-codespaces": {
      "command": "node",
      "args": ["/absolute/path/to/codespace-mcp/dist/index.js"]
    }
  }
}
```

Restart the client after building. Available tools:

- `github_auth_status`, `start_github_login`, `check_github_login`, and `cancel_github_login` to authenticate the local GitHub CLI through GitHub's device flow
- `list_codespaces`, `get_codespace`, `start_codespace`, `stop_codespace`, and `get_codespace_logs`
- `create_codespace` to create a Codespace for a repository
- `run_command` to execute a command in a Codespace
- `start_command`, `read_command_output`, and `stop_command` to follow long-running command output
- `list_ports` to retrieve preview URLs for forwarded ports
- `forward_port` and `stop_port_forward` to manage a localhost tunnel

To preview a running app, call `forward_port` with its remote port and an available local port, then open the returned `http://127.0.0.1:<port>/` URL. The tunnel is private to the machine running this MCP server. The chatbot must support opening local URLs to display the app inside its UI; otherwise, open the URL in a local browser. This server does not publish ports publicly or provide screenshots.

## Security notes

Call `start_github_login` from the chatbot, then enter the returned one-time code at the returned GitHub verification URL. The login requests the `codespace` scope. The MCP server never asks for a password or token; GitHub CLI stores the resulting credential using its configured credential store (or its own fallback storage). `github_auth_status` checks the local CLI login. `create_codespace` and `start_codespace` can incur charges, while `stop_codespace` interrupts running processes; require user approval before these calls. `run_command` executes user-provided shell commands inside the selected Codespace; configure your MCP client to request approval before tool calls, especially for destructive actions. The local port-forwarding tool binds through the GitHub CLI's loopback-only default. Forwarders and pending login processes are stopped when this MCP server exits.

Long-running command logs are written with owner-only permissions under `/tmp/codespace-mcp-<session-id>.log` in the Codespace. Call `stop_command` when the command is no longer needed; it terminates the process group and removes its log.

This is a local starter, not a hosted multi-user server. A remote deployment needs an OAuth authorization flow and per-user credential isolation.
