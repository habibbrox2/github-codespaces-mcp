export const MAX_COMMAND_LENGTH = 8_000;
export const MAX_OUTPUT_CHUNK_BYTES = 30_000;

export type CreateCodespaceOptions = {
  repository: string;
  branch?: string;
  displayName?: string;
  machine?: string;
};

export function validateRepository(repository: string): string {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*\/[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(repository)) {
    throw new Error("Repository must be in owner/repository format.");
  }
  return repository;
}

export function buildCreateCodespaceArgs(options: CreateCodespaceOptions): string[] {
  const args = ["codespace", "create", "--repo", validateRepository(options.repository)];
  if (options.branch !== undefined) {
    if (!options.branch.trim() || options.branch.length > 255 || options.branch.startsWith("-") || options.branch.includes("\0")) {
      throw new Error("Branch must be non-empty, at most 255 characters, and must not start with a hyphen.");
    }
    args.push("--branch", options.branch);
  }
  if (options.displayName !== undefined) {
    if (!options.displayName.trim() || options.displayName.length > 48 || options.displayName.includes("\0")) {
      throw new Error("Display name must be non-empty and no longer than 48 characters.");
    }
    args.push("--display-name", options.displayName);
  }
  if (options.machine !== undefined) {
    if (!/^[a-zA-Z0-9-]+$/.test(options.machine)) {
      throw new Error("Machine name may contain only letters, numbers, and hyphens.");
    }
    args.push("--machine", options.machine);
  }
  args.push("--default-permissions");
  return args;
}

export function parseDeviceLoginOutput(output: string): { code: string; url: string } | undefined {
  const code = output.match(/one-time code:\s*([A-Z0-9]{4,}-[A-Z0-9]{4,})/i)?.[1];
  const url = output.match(/https:\/\/github\.com\/login\/device\b/i)?.[0];
  return code && url ? { code, url } : undefined;
}

export function validateCodespaceName(name: string): string {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9-]*$/.test(name)) {
    throw new Error("Codespace name may contain only letters, numbers, and hyphens.");
  }
  return name;
}

export function validatePort(port: number): number {
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error("Port must be an integer from 1 to 65535.");
  }
  return port;
}

export function validateCommand(command: string): string {
  if (command.trim().length === 0 || command.length > MAX_COMMAND_LENGTH || command.includes("\0")) {
    throw new Error(`Command must be non-empty, contain no NUL bytes, and be at most ${MAX_COMMAND_LENGTH} characters.`);
  }
  return command;
}

export function buildRemoteCommandArgs(codespace: string, command: string): string[] {
  return [
    "codespace",
    "ssh",
    "--codespace",
    validateCodespaceName(codespace),
    "--",
    validateCommand(command),
  ];
}

function validateSessionId(sessionId: string): string {
  if (!/^[a-f0-9-]{36}$/.test(sessionId)) {
    throw new Error("Invalid command session ID.");
  }
  return sessionId;
}

export function buildStartCommand(sessionId: string, command: string): string {
  const id = validateSessionId(sessionId);
  const encoded = Buffer.from(validateCommand(command), "utf8").toString("base64");
  const logPath = `/tmp/codespace-mcp-${id}.log`;
  return `umask 077; nohup setsid bash -c 'printf %s ${encoded} | base64 -d | bash' > '${logPath}' 2>&1 < /dev/null & echo $!`;
}

export function buildReadCommand(sessionId: string, pid: number, offset: number): string {
  const id = validateSessionId(sessionId);
  if (!Number.isSafeInteger(pid) || pid < 2 || !Number.isSafeInteger(offset) || offset < 0) {
    throw new Error("Invalid command session state.");
  }
  const logPath = `/tmp/codespace-mcp-${id}.log`;
  return `if [ -f '${logPath}' ]; then tail -c +${offset + 1} '${logPath}' | head -c ${MAX_OUTPUT_CHUNK_BYTES} | base64 | tr -d '\\n'; fi; printf '\\n'; if kill -0 -- -${pid} 2>/dev/null; then printf running; else printf exited; fi`;
}

export function buildStopCommand(sessionId: string, pid: number): string {
  const id = validateSessionId(sessionId);
  if (!Number.isSafeInteger(pid) || pid < 2) {
    throw new Error("Invalid command session state.");
  }
  const logPath = `/tmp/codespace-mcp-${id}.log`;
  return `if kill -0 -- -${pid} 2>/dev/null; then kill -TERM -- -${pid}; fi; rm -f -- '${logPath}'; printf 'stopped'`;
}

export function buildForwardArgs(codespace: string, remotePort: number, localPort: number): string[] {
  return [
    "codespace",
    "ports",
    "forward",
    `${validatePort(remotePort)}:${validatePort(localPort)}`,
    "--codespace",
    validateCodespaceName(codespace),
  ];
}
