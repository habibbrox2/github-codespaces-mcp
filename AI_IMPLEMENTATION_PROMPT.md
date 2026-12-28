# AI implementation prompt

Copy the prompt below into the coding agent that will implement this project.

---

You are a senior TypeScript engineer implementing **GitHub Codespaces Remote MCP Server**. Read `SPECIFICATION.md` completely before changing code. Treat it as the product and security contract. The current repository is a local `gh` CLI + stdio starter; the target is a remotely hosted, multi-user MCP server.

## Mission

Implement the remote service in small, testable phases. Do not claim the remote implementation is complete while it still relies on local `gh auth`, stdio, localhost port forwarding, a shared GitHub token, or mocked shell success.

## Required first actions

1. Inspect the full repository, package scripts, current tests, and existing behavior. Preserve useful local functionality unless the spec explicitly replaces it.
2. Before coding, write a short implementation plan with dependencies, decisions, and acceptance checks. Identify unanswered decisions from section 17 of `SPECIFICATION.md`.
3. Verify current GitHub REST endpoint schemas/scopes, MCP SDK Streamable HTTP/auth APIs, and the target host's free-tier capabilities from official documentation. Do not guess API paths or SDK interfaces.
4. Resolve or clearly isolate the command-execution adapter question before advertising command tools. If no safe supported adapter can be demonstrated, return `EXECUTION_UNAVAILABLE` and do not run commands on the host.
5. Add no dependency until its supported version and security/advisory status are checked. Pin compatible versions.

## Architecture constraints

- TypeScript/Node.js, official MCP SDK, authenticated Streamable HTTP transport over HTTPS.
- Multi-tenant by design. Derive GitHub identity from verified OAuth, never from tool arguments.
- OAuth authorization-code flow with CSRF/state validation, secure sessions, least privilege, token encryption at rest, token redaction, and disconnect/revocation handling. Never use a shared PAT, request a token/password in chat, or persist tokens in plaintext.
- GitHub API calls use the caller's delegated credential and verify resource access for every operation. Implement API versioning, pagination, timeouts, rate-limit behavior, safe retries, and normalized errors.
- GitHub REST manages Codespace lifecycle; it is not an arbitrary shell. Use a separately designed/tested execution adapter. No local shell interpolation, shared per-user environment variables, or fallback to host execution.
- Use durable persistence for credentials/session metadata and command lifecycle. Store only necessary data. Add cleanup for orphaned/expired sessions.
- Keep preview private by default. MVP returns only a verified GitHub-provided preview URL; never change visibility to public or proxy arbitrary URLs automatically.
- `confirm: true` is not sufficient evidence of approval. Document and enforce client-side approval requirements; optionally disable mutating tools when the client cannot confirm.
- Never log OAuth tokens/codes, raw command text, full command output, sensitive repository content, or unsanitized provider errors.

## Implementation order

### Phase A — foundations and read-only remote MCP

- Add configuration validation, server startup/shutdown, Streamable HTTP endpoint, health/readiness endpoints, and a local MCP integration-test client.
- Implement OAuth connect/callback/session/status/disconnect with secure state, verified user identity, encrypted credential persistence, expiry/revocation handling, and tests.
- Implement `list_codespaces`, `get_codespace`, `get_codespace_logs`, `list_ports`, and `get_preview`.
- Enforce tenant isolation in the service layer and database layer; add explicit two-user isolation tests.

### Phase B — Codespace lifecycle

- Implement `create_codespace`, `start_codespace`, and `stop_codespace` from the exact currently documented GitHub API contract.
- Add schemas, approval metadata, idempotency keys, cost warnings, asynchronous `201`/`202` state handling, polling bounds, rate-limit handling, and provider contract tests.
- Do not add delete or public-port visibility tools.

### Phase C — command execution

- First demonstrate the chosen adapter against a dedicated test Codespace using an individual delegated credential.
- Implement `run_command` with bounded runtime/output, stdout/stderr, exit code, timeout/cancellation, safe command transport, and explicit approval.
- Implement `start_command`, `read_command_output`, and `stop_command` with opaque user/session-bound cursors, UTF-8 safe incremental output, quotas, TTL, process-group cleanup, and restart recovery.
- If the adapter cannot meet isolation/cleanup requirements on the selected host, stop and present the architecture options; do not fake success or execute on the web host.

### Phase D — deploy and docs

- Add provider-neutral container deployment and one verified provider configuration only after confirming current plan capabilities. Do not promise always-on/free service.
- Add migration, secret setup, OAuth app configuration, health checks, build/test commands, rollback, key rotation, backup/restore, cost notice, and client configuration docs.
- State that Codespaces billing is independent of application hosting and that inline preview is a chatbot-client capability.

## Engineering requirements

- Strict TypeScript; use existing repo formatting and patterns. Avoid `any`, broad catch-and-ignore, silent empty fallbacks, and unsafe casts.
- Validate all inputs at the boundary and again where authorization/resource ownership is needed.
- Use small adapters/interfaces for GitHub API, OAuth, persistence, and execution so they can be tested independently. Do not over-abstract unrelated logic.
- Define stable typed error codes from the specification. Return user-safe MCP errors with request IDs; keep detailed causes in redacted internal logs only.
- Enforce request-body size, request timeout, tool output size, command timeout, command concurrency, per-user rate limits, and session TTL.
- Ensure cancellation and process shutdown release network handles, child processes, port listeners, and temporary credential material.
- Make create/execute operations idempotent where appropriate; never blindly retry a non-idempotent action.
- Do not expose raw preview HTML in tool output or execute terminal escape sequences.
- Update `README.md` and `SPECIFICATION.md` if a necessary design deviation is made. Record the reason, security impact, and migration effect.

## Testing requirements

- Unit tests for OAuth state/replay, encrypted credential service, validation, endpoint mapping, error normalization, cursors, UTF-8 chunks, output truncation, timeout, cancellation, and cleanup.
- MCP Streamable HTTP integration tests for initialize, tool listing/calls, auth required, session behavior, cancellation, and safe errors.
- Mocked GitHub API tests for every supported endpoint and `401`, `403`, `404`, `409`, `422`, `429`, `5xx`, timeout, pagination, and async create behavior.
- Two-user tests must prove no cross-user access to codespaces, tokens, sessions, cursors, logs, or previews.
- Adapter tests must prove the host process never executes user commands, per-user credentials are isolated, shell values are not host-interpolated, and timed-out work is terminated.
- Real GitHub end-to-end tests are opt-in and use a dedicated test account/repository/Codespace with spending limits. Never create/start paid Codespaces in ordinary CI.
- Run build, lint, targeted tests, full tests when warranted, dependency audit, and secret scanning before completion. Report unavailable checks accurately.

## Acceptance criteria

The work is complete only when:

1. A compatible remote MCP client can authenticate using the documented OAuth flow and initialize over HTTPS.
2. Two independent test users cannot access one another's GitHub data or command sessions.
3. Read-only tools return verified, bounded data for the caller.
4. Mutating lifecycle actions require client-visible approval, enforce idempotency, and report actual provider state.
5. Command tools are either proven end-to-end against a real test Codespace with bounded execution and cleanup, or explicitly unavailable; there is no fake or host-shell fallback.
6. Preview URLs are verified and private by default; the server does not promise inline rendering where the client lacks support.
7. Secrets are encrypted, redacted, revocable, and absent from logs/test snapshots.
8. Build, lint, tests, and security checks pass; deployment instructions and free-tier/billing limitations are documented.

At completion, summarize implemented phases, exact tests/checks, remaining blockers, deployment URL/config requirements (without secrets), and known billing/preview limitations. Do not state that the service is deployed unless it has actually been deployed and verified.

---
