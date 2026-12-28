import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  buildCreateCodespaceArgs,
  buildReadCommand,
  buildStartCommand,
  buildStopCommand,
  buildForwardArgs,
  buildRemoteCommandArgs,
  parseDeviceLoginOutput,
  validateCodespaceName,
  validatePort,
} from "./core.js";

const MAX_OUTPUT_LENGTH = 30_000;
const forwarders = new Map<string, ChildProcess>();
const liveCommands = new Map<
  string,
  { codespace: string; pid: number; offset: number; decoder: TextDecoder }
>();
type LoginSession = {
  child: ChildProcess;
  output: string;
  code?: string;
  verificationUrl?: string;
  exitCode?: number;
};
const loginSessions = new Map<string, LoginSession>();

function runGh(args: string[], timeoutMs = 120_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn("gh", args, { stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    let errorOutput = "";
    let truncated = false;
    let settled = false;
    const timeout = setTimeout(() => {
      child.kill("SIGTERM");
      finish(new Error(`GitHub CLI command timed out after ${timeoutMs / 1000} seconds.`));
    }, timeoutMs);

    const append = (current: string, chunk: Buffer): string => {
      const next = current + chunk.toString("utf8");
      if (next.length > MAX_OUTPUT_LENGTH) {
        truncated = true;
        return next.slice(0, MAX_OUTPUT_LENGTH);
      }
      return next;
    };
    const finish = (error?: Error, result?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (error) reject(error);
      else resolve(`${result ?? ""}${truncated ? "\n[output truncated]" : ""}`);
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      output = append(output, chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      errorOutput = append(errorOutput, chunk);
    });
    child.once("error", (error) => finish(new Error(`Unable to start GitHub CLI: ${error.message}`)));
    child.once("close", (code) => {
      if (code === 0) {
        finish(undefined, output);
      } else {
        finish(new Error(errorOutput.trim() || `GitHub CLI exited with code ${code ?? "unknown"}.`));
      }
    });
  });
}

function textResult(text: string) {
  return { content: [{ type: "text" as const, text }] };
}

function errorResult(error: unknown) {
  return {
    content: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }],
    isError: true,
  };
}

function parseJson<T>(value: string): T {
  try {
    return JSON.parse(value) as T;
  } catch {
    throw new Error("GitHub CLI returned invalid JSON.");
  }
}

function checkGhAuthentication(): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const child = spawn("gh", ["auth", "status", "--hostname", "github.com"], {
      stdio: "ignore",
    });
    let settled = false;
    const finish = (error?: Error, authenticated = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (error) reject(error);
      else resolve(authenticated);
    };
    const timeout = setTimeout(() => {
      child.kill("SIGTERM");
      finish(new Error("GitHub authentication status check timed out."));
    }, 10_000);
    child.once("error", (error) => finish(new Error(`Unable to start GitHub CLI: ${error.message}`)));
    child.once("close", (code) => finish(undefined, code === 0));
  });
}

function readActiveLogin() {
  return [...loginSessions.entries()].find(([, session]) => session.exitCode === undefined);
}

function appendLoginOutput(session: LoginSession, chunk: Buffer) {
  session.output = `${session.output}${chunk.toString("utf8")}`.slice(-8_000);
  const device = parseDeviceLoginOutput(session.output);
  if (device) {
    session.code = device.code;
    session.verificationUrl = device.url;
  }
}

async function waitForDeviceCode(session: LoginSession): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (session.code && session.verificationUrl) return;
    if (session.exitCode !== undefined) {
      throw new Error(`gh auth login exited before providing a device code (exit code ${session.exitCode}).`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  session.child.kill("SIGTERM");
  throw new Error("gh auth login did not provide a device code within 20 seconds.");
}

const server = new McpServer({
  name: "codespace-mcp",
  version: "0.1.0",
});

server.registerTool(
  "github_auth_status",
  {
    description: "Check whether the local GitHub CLI is authenticated to github.com.",
    inputSchema: {},
  },
  async () => {
    try {
      const active = readActiveLogin();
      return textResult(
        JSON.stringify({
          authenticated: await checkGhAuthentication(),
          login_in_progress: Boolean(active),
          ...(active ? { session_id: active[0] } : {}),
        }),
      );
    } catch (error) {
      return errorResult(error);
    }
  },
);

server.registerTool(
  "start_github_login",
  {
    description:
      "Start local GitHub CLI device login or add the Codespaces scope to the existing login. Return the one-time code and verification URL for the user to complete at github.com/login/device; never request their password or token.",
    inputSchema: {},
  },
  async () => {
    try {
      const authenticated = await checkGhAuthentication();

      const active = readActiveLogin();
      if (active) {
        const [, session] = active;
        if (!session.code || !session.verificationUrl) {
          throw new Error("A GitHub login flow is already starting; check github_auth_status shortly.");
        }
        return textResult(
          `Open ${session.verificationUrl} and enter ${session.code}. ` +
            `After approval, call github_auth_status. Session: ${active[0]}`,
        );
      }

      const sessionId = randomUUID();
      const authArgs = authenticated
        ? ["auth", "refresh", "--hostname", "github.com", "--scopes", "codespace"]
        : [
            "auth",
            "login",
            "--hostname",
            "github.com",
            "--git-protocol",
            "https",
            "--web",
            "--scopes",
            "codespace",
          ];
      const child = spawn(
        "gh",
        authArgs,
        {
          env: { ...process.env, GH_BROWSER: "echo" },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      const session: LoginSession = { child, output: "" };
      loginSessions.set(sessionId, session);
      child.stdout?.on("data", (chunk: Buffer) => appendLoginOutput(session, chunk));
      child.stderr?.on("data", (chunk: Buffer) => appendLoginOutput(session, chunk));
      child.once("error", (error) => {
        session.output = error.message;
        session.exitCode = 1;
      });
      child.once("close", (code) => {
        session.exitCode = code ?? 1;
      });
      try {
        await waitForDeviceCode(session);
      } catch (error) {
        loginSessions.delete(sessionId);
        throw error;
      }
      return textResult(
        `Open ${session.verificationUrl} and enter ${session.code}. ` +
          `After approval, call github_auth_status. Session: ${sessionId}`,
      );
    } catch (error) {
      return errorResult(error);
    }
  },
);

server.registerTool(
  "check_github_login",
  {
    description: "Check whether a GitHub device login started by this MCP server has completed.",
    inputSchema: { session_id: z.string().uuid() },
  },
  async ({ session_id }) => {
    try {
      const session = loginSessions.get(session_id);
      if (!session) throw new Error("GitHub login session not found in this MCP server.");
      if (await checkGhAuthentication()) {
        loginSessions.delete(session_id);
        return textResult("GitHub CLI is authenticated to github.com.");
      }
      if (session.exitCode !== undefined) {
        loginSessions.delete(session_id);
        throw new Error(`gh auth login exited with code ${session.exitCode} before authentication completed.`);
      }
      return textResult("Waiting for browser approval. Complete the device flow, then check again.");
    } catch (error) {
      return errorResult(error);
    }
  },
);

server.registerTool(
  "cancel_github_login",
  {
    description: "Cancel a pending GitHub device login started by this MCP server.",
    inputSchema: { session_id: z.string().uuid() },
  },
  async ({ session_id }) => {
    const session = loginSessions.get(session_id);
    if (!session) return errorResult(new Error("GitHub login session not found in this MCP server."));
    session.child.kill("SIGTERM");
    loginSessions.delete(session_id);
    return textResult("GitHub login cancelled.");
  },
);

server.registerTool(
  "list_codespaces",
  {
    description: "List the authenticated user's GitHub Codespaces.",
    inputSchema: {},
  },
  async () => {
    try {
      const output = await runGh([
        "codespace",
        "list",
        "--json",
        "name,displayName,repository,state,lastUsedAt",
      ]);
      return textResult(JSON.stringify(parseJson(output), null, 2));
    } catch (error) {
      return errorResult(error);
    }
  },
);

server.registerTool(
  "get_codespace",
  {
    description: "Get the current state and details of a Codespace.",
    inputSchema: { codespace: z.string().min(1).max(128) },
  },
  async ({ codespace }) => {
    try {
      const name = validateCodespaceName(codespace);
      const output = await runGh([
        "codespace",
        "view",
        "--codespace",
        name,
        "--json",
        "name,displayName,repository,state,machineName,location,lastUsedAt",
      ]);
      return textResult(JSON.stringify(parseJson(output), null, 2));
    } catch (error) {
      return errorResult(error);
    }
  },
);

server.registerTool(
  "start_codespace",
  {
    description:
      "Start a stopped Codespace. Starting it may incur charges; require explicit user confirmation before calling.",
    inputSchema: {
      codespace: z.string().min(1).max(128),
      confirm: z.literal(true),
    },
  },
  async ({ codespace }) => {
    try {
      const name = validateCodespaceName(codespace);
      const output = await runGh([
        "api",
        "--method",
        "POST",
        `/user/codespaces/${name}/start`,
      ]);
      return textResult(output || `Start requested for Codespace ${name}.`);
    } catch (error) {
      return errorResult(error);
    }
  },
);

server.registerTool(
  "stop_codespace",
  {
    description:
      "Stop a running Codespace. This interrupts its processes; require explicit user confirmation before calling.",
    inputSchema: {
      codespace: z.string().min(1).max(128),
      confirm: z.literal(true),
    },
  },
  async ({ codespace }) => {
    try {
      const name = validateCodespaceName(codespace);
      const output = await runGh(["codespace", "stop", "--codespace", name]);
      return textResult(output || `Stop requested for Codespace ${name}.`);
    } catch (error) {
      return errorResult(error);
    }
  },
);

server.registerTool(
  "create_codespace",
  {
    description:
      "Create a Codespace for a repository. Codespace usage can incur charges; require explicit user confirmation before calling. Additional permissions are not automatically granted.",
    inputSchema: {
      repository: z.string().min(3).max(255),
      branch: z.string().min(1).max(255).optional(),
      display_name: z.string().min(1).max(48).optional(),
      machine: z.string().min(1).max(64).optional(),
      confirm: z.literal(true),
    },
  },
  async ({ repository, branch, display_name, machine }) => {
    try {
      const output = await runGh(
        buildCreateCodespaceArgs({
          repository,
          ...(branch === undefined ? {} : { branch }),
          ...(display_name === undefined ? {} : { displayName: display_name }),
          ...(machine === undefined ? {} : { machine }),
        }),
        600_000,
      );
      return textResult(output || "Codespace creation completed.");
    } catch (error) {
      return errorResult(error);
    }
  },
);

server.registerTool(
  "get_codespace_logs",
  {
    description: "Retrieve recent startup and setup logs for a Codespace.",
    inputSchema: { codespace: z.string().min(1).max(128) },
  },
  async ({ codespace }) => {
    try {
      const name = validateCodespaceName(codespace);
      const output = await runGh(["codespace", "logs", "--codespace", name]);
      return textResult(output || "(no Codespaces logs returned)");
    } catch (error) {
      return errorResult(error);
    }
  },
);

server.registerTool(
  "run_command",
  {
    description:
      "Run a shell command in a Codespace and return its output. This executes user-provided code remotely; obtain user confirmation before destructive commands.",
    inputSchema: {
      codespace: z.string().min(1).max(128),
      command: z.string().min(1).max(8_000),
      timeout_seconds: z.number().int().min(1).max(120).default(30),
    },
  },
  async ({ codespace, command, timeout_seconds }) => {
    try {
      const output = await runGh(
        buildRemoteCommandArgs(codespace, command),
        timeout_seconds * 1_000,
      );
      return textResult(output || "(command completed with no output)");
    } catch (error) {
      return errorResult(error);
    }
  },
);

server.registerTool(
  "start_command",
  {
    description:
      "Start a long-running shell command in a Codespace and return a session ID. Use read_command_output to poll its live output and stop_command to terminate it.",
    inputSchema: {
      codespace: z.string().min(1).max(128),
      command: z.string().min(1).max(8_000),
    },
  },
  async ({ codespace, command }) => {
    try {
      const name = validateCodespaceName(codespace);
      const sessionId = randomUUID();
      const output = await runGh(
        buildRemoteCommandArgs(name, buildStartCommand(sessionId, command)),
        30_000,
      );
      const pid = Number(output.trim());
      if (!Number.isSafeInteger(pid) || pid < 2) {
        throw new Error("Could not start the remote command; no valid process ID was returned.");
      }
      liveCommands.set(sessionId, { codespace: name, pid, offset: 0, decoder: new TextDecoder() });
      return textResult(`Command session started: ${sessionId}`);
    } catch (error) {
      return errorResult(error);
    }
  },
);

server.registerTool(
  "read_command_output",
  {
    description: "Read newly produced output and running status for a long-running Codespace command.",
    inputSchema: { session_id: z.string().uuid() },
  },
  async ({ session_id }) => {
    try {
      const session = liveCommands.get(session_id);
      if (!session) throw new Error("Command session not found in this MCP server.");
      const output = await runGh(
        buildRemoteCommandArgs(
          session.codespace,
          buildReadCommand(session_id, session.pid, session.offset),
        ),
      );
      const [encoded = "", state = ""] = output.trimEnd().split(/\r?\n/);
      if (state !== "running" && state !== "exited") {
        throw new Error("Could not read command session status.");
      }
      const bytes = Buffer.from(encoded, "base64");
      session.offset += bytes.length;
      const text = session.decoder.decode(bytes, { stream: state === "running" });
      return textResult(`${text || "(no new output)"}\nProcess status: ${state}`);
    } catch (error) {
      return errorResult(error);
    }
  },
);

server.registerTool(
  "stop_command",
  {
    description: "Terminate and remove the log for a long-running Codespace command session.",
    inputSchema: { session_id: z.string().uuid() },
  },
  async ({ session_id }) => {
    try {
      const session = liveCommands.get(session_id);
      if (!session) throw new Error("Command session not found in this MCP server.");
      const output = await runGh(
        buildRemoteCommandArgs(
          session.codespace,
          buildStopCommand(session_id, session.pid),
        ),
      );
      liveCommands.delete(session_id);
      return textResult(output.trim() || "Command session stopped and log removed.");
    } catch (error) {
      return errorResult(error);
    }
  },
);

server.registerTool(
  "list_ports",
  {
    description: "List forwarded ports and preview URLs for a Codespace.",
    inputSchema: { codespace: z.string().min(1).max(128) },
  },
  async ({ codespace }) => {
    try {
      const name = validateCodespaceName(codespace);
      const output = await runGh([
        "codespace",
        "ports",
        "--codespace",
        name,
        "--json",
        "sourcePort,label,browseUrl,visibility",
      ]);
      return textResult(JSON.stringify(parseJson(output), null, 2));
    } catch (error) {
      return errorResult(error);
    }
  },
);

server.registerTool(
  "forward_port",
  {
    description:
      "Forward a Codespace port to localhost so a local browser or compatible chatbot preview can reach it. The tunnel runs until stopped or this MCP server exits.",
    inputSchema: {
      codespace: z.string().min(1).max(128),
      remote_port: z.number().int().min(1).max(65_535),
      local_port: z.number().int().min(1).max(65_535),
    },
  },
  async ({ codespace, remote_port, local_port }) => {
    try {
      const name = validateCodespaceName(codespace);
      const remotePort = validatePort(remote_port);
      const localPort = validatePort(local_port);
      const key = `${name}:${remotePort}:${localPort}`;
      if (forwarders.has(key)) {
        return textResult(`Already forwarding http://127.0.0.1:${localPort}/`);
      }

      const child = spawn("gh", buildForwardArgs(name, remotePort, localPort), {
        stdio: "ignore",
      });
      forwarders.set(key, child);
      let spawnError: Error | undefined;
      child.once("error", (error) => {
        spawnError = error;
        forwarders.delete(key);
      });
      child.once("exit", () => forwarders.delete(key));
      await new Promise((resolve) => setTimeout(resolve, 750));
      if (spawnError) throw new Error(`Unable to start port forwarding: ${spawnError.message}`);
      if (child.exitCode !== null || child.signalCode !== null) {
        forwarders.delete(key);
        throw new Error("Port forwarding exited before the tunnel was established.");
      }

      return textResult(
        `Forwarding Codespace port ${remotePort} to http://127.0.0.1:${localPort}/. ` +
          "This local URL is reachable only from this machine; the chatbot client must support opening local preview URLs.",
      );
    } catch (error) {
      return errorResult(error);
    }
  },
);

server.registerTool(
  "stop_port_forward",
  {
    description: "Stop a port-forwarding tunnel started by this MCP server.",
    inputSchema: {
      codespace: z.string().min(1).max(128),
      remote_port: z.number().int().min(1).max(65_535),
      local_port: z.number().int().min(1).max(65_535),
    },
  },
  async ({ codespace, remote_port, local_port }) => {
    try {
      const key = `${validateCodespaceName(codespace)}:${validatePort(remote_port)}:${validatePort(local_port)}`;
      const child = forwarders.get(key);
      if (!child) return textResult("No matching tunnel is running.");
      child.kill("SIGTERM");
      forwarders.delete(key);
      return textResult("Port-forwarding tunnel stopped.");
    } catch (error) {
      return errorResult(error);
    }
  },
);

const transport = new StdioServerTransport();
await server.connect(transport);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    for (const child of forwarders.values()) child.kill("SIGTERM");
    for (const { child } of loginSessions.values()) child.kill("SIGTERM");
    void server.close();
  });
}

process.once("exit", () => {
  for (const child of forwarders.values()) child.kill("SIGTERM");
  for (const { child } of loginSessions.values()) child.kill("SIGTERM");
});
