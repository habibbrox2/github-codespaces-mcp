# GitHub Codespaces Remote MCP Server

**Document status:** Implementation specification  
**Product:** `github-codespaces-mcp`  
**Primary audience:** Product owner, implementers, coding agents, operators  
**Last updated:** 2026-12-28

## 1. Executive summary

Build a remotely hosted, multi-user Model Context Protocol (MCP) server that lets an authorized chatbot help a user manage that user's GitHub Codespaces, run commands, inspect command output, and open a development preview when the chatbot client supports it.

Unlike the local starter, the hosted service cannot depend on a pre-authenticated local GitHub CLI, stdio transport, or a localhost port forward. It must provide authenticated Streamable HTTP MCP, per-user GitHub OAuth, durable encrypted credential storage, and a remote execution adapter. Codespace lifecycle operations use GitHub's Codespaces REST API where available. GitHub's REST API does not execute arbitrary shell commands; remote command execution is a separate transport concern and must be implemented and tested rather than simulated.

The initial release is a single-user-at-a-time-per-operation service with multi-user account isolation. It is not a public shell, code-hosting service, or preview hosting platform. It must not expose a port publicly or execute a mutating command without a user-visible approval step.

### Current implementation status

The repository includes a development-only Streamable HTTP spike with a static bearer and one configured GitHub token, plus read-only account/Codespaces tools. It is intentionally blocked from production startup. Production OAuth, multi-user persistence, lifecycle API tools on the remote transport, and a verified remote command adapter are not implemented yet. Do not interpret the dev spike as a hosted-ready service.

## 2. Product goals

### 2.1 Goals

1. Let a user connect a compatible MCP chatbot to one remote MCP endpoint.
2. Authenticate each user to GitHub independently; never share a service account token between users.
3. List, inspect, create, start, stop, and retrieve logs for the authenticated user's Codespaces.
4. Run bounded commands in a selected Codespace and retrieve incremental output for long-running processes.
5. Return a useful Codespaces app preview URL when the port API makes one available and the user has authorized the required visibility.
6. Work on a low-cost/free-tier container host where practical, while clearly stating that Codespaces compute/storage charges are separate.
7. Apply least privilege, explicit approval for impactful actions, auditable operations, and predictable cleanup.

### 2.2 Non-goals for the first release

- Replacing VS Code, the GitHub website, or a full remote desktop.
- Hosting, storing, or proxying arbitrary user applications.
- Making Codespaces ports public by default.
- Running arbitrary host-level tools, Docker-in-Docker, or unrestricted network scans.
- Supporting GitHub Enterprise Server unless explicitly enabled and separately tested.
- Guaranteeing continuous uptime on a free hosting plan.
- Building a chatbot UI. The MCP client controls confirmation dialogs and how previews are rendered.
- Building a general-purpose terminal emulator with interactive TTY support. Commands are non-interactive in the initial release.

## 3. Users and terminology

- **End user:** GitHub account owner who authorizes the service and owns or can access the target repository/Codespace.
- **MCP client:** Chatbot or agent that connects to the server using Streamable HTTP and presents tool approvals/results to the user.
- **MCP server:** This application, hosted at a public HTTPS origin.
- **Execution adapter:** Isolated component that connects to a Codespace to run a command and fetch output. It is not the GitHub REST API.
- **Preview:** A URL for a web application listening on a Codespace port. Showing it inline is a client/UI capability, not a guarantee of MCP transport.

## 4. User experience and flows

### 4.1 First-time connection and GitHub authorization

1. User adds the remote MCP URL in a compatible client.
2. Client starts the MCP authorization flow and redirects the user to GitHub authorization.
3. Service validates the OAuth callback's `state`, exchanges the authorization code server-side, fetches the GitHub user identity, and creates a server session.
4. Service stores only the minimum credential material needed for the user's operations, encrypted at rest. It associates tokens with the verified GitHub user ID, not a username supplied by the client.
5. Client completes MCP initialization and calls `github_auth_status`.
6. If authorization is missing, expired, revoked, or insufficient, tools return a clear reconnect/reauthorize instruction. They must not report success-shaped empty data.

The server must not ask users to paste passwords, personal access tokens, OAuth codes, or device codes into chat. Do not reuse the local starter's `gh auth login` device-code flow for the hosted multi-user service.

### 4.2 Select and inspect a Codespace

1. User asks to work on a repository or existing Codespace.
2. Client calls `list_codespaces` (optionally filtered by repository).
3. Server uses the caller's OAuth credential, requests only that caller's resources, and returns a bounded set of safe metadata: Codespace name, repository, branch/ref when available, state, region, machine summary, timestamps.
4. User selects a Codespace; client calls `get_codespace`.
5. The chatbot tells the user if the Codespace is stopped, starting, unavailable, or already running.

### 4.3 Create a Codespace

1. Chatbot asks the user to choose/confirm a repository, branch, machine size, region, and optional display name.
2. Chatbot explains that Codespaces compute/storage may incur charges and that repository devcontainer permissions may be requested.
3. Client presents a confirmation UI. Only after approval does it call `create_codespace` with `confirm: true`.
4. Server validates ownership/access and input fields, submits the GitHub API create request, and returns the Codespace ID/name and current provisioning state.
5. Provisioning may be asynchronous. The chatbot polls `get_codespace` or `get_codespace_logs` with a bounded interval and stop condition. It must not create duplicate Codespaces on retry without checking the original request/result.

### 4.4 Start and stop a Codespace

- **Start:** Explain possible billing, request explicit client-side approval, call `start_codespace`, then poll state until running, failed, or timeout.
- **Stop:** Explain that all running processes and previews may be interrupted, request explicit approval, call `stop_codespace`, and report the resulting state.
- Idempotency: Starting an already-running Codespace and stopping an already-stopped one should return a clear no-op/current-state result, not an opaque failure where possible.

### 4.5 Run a short command

1. Chatbot names the Codespace and exact command; it must not silently substitute a different command.
2. Client obtains user approval according to its tool-call policy. Destructive or privileged commands require explicit approval.
3. Client calls `run_command` with a bounded timeout and output limit.
4. Server validates the Codespace belongs to the authenticated user, ensures it is running, invokes the execution adapter with the user's scoped credential, captures stdout/stderr/exit status, and terminates work on timeout or cancellation.
5. Server returns stdout, stderr, exit code, duration, truncation indicator, and a request ID. Secrets should be redacted where possible and never written to server logs.

### 4.6 Run a long-lived process and follow output

1. Client asks approval and calls `start_command` with a command and optional working directory.
2. Server creates a cryptographically random session ID scoped to the authenticated user and Codespace, launches the process in an isolated session, and returns the session ID and initial state.
3. Client periodically calls `read_command_output(session_id, cursor)`; server returns only newly available output plus an opaque next cursor and process state.
4. The client uses backoff, respects rate limits, and presents output as untrusted text (never execute terminal control sequences).
5. User or agent calls `stop_command`; the server terminates the process group, closes the execution channel, expires the session, and reports final status.
6. Sessions expire automatically after a configurable inactivity/maximum lifetime. Expiry and server restart must not orphan unbounded processes.

### 4.7 Open a live preview

1. User starts a web application in a Codespace and tells the chatbot its listening port.
2. Client calls `list_ports` to inspect available ports/URLs.
3. If a port is not forwarded, chatbot explains the access choice and asks the user before changing visibility.
4. `get_preview` returns the HTTPS URL, port, visibility, expiry/access notes, and supported display mode. Do not return a fabricated URL.
5. Client opens the URL in its browser panel if supported; otherwise it offers an open-in-browser link.
6. The MCP server never changes a port to public automatically.

**Important product boundary:** Streamable HTTP MCP tools can return a URL, but cannot force an arbitrary chatbot to embed a live webpage. Inline preview requires client support for opening the returned URL or a separately implemented, explicitly supported MCP Apps/UI extension. The first release returns links only. A secure preview proxy is a later, separate feature; do not proxy arbitrary private Codespaces traffic in the MVP.

### 4.8 Disconnect and revoke access

1. User disconnects the MCP integration or invokes `disconnect_github`.
2. Service invalidates its session, removes/revokes stored credentials where supported, terminates the user's active command sessions and adapter leases, and clears associated transient state.
3. User can also revoke OAuth access on GitHub; subsequent API requests detect revocation, invalidate local state, and ask the user to reconnect.

## 5. Client flow

### 5.1 MCP client connection

- HTTPS endpoint: `https://<service-origin>/mcp`.
- Transport: MCP Streamable HTTP. Support `POST` and the protocol-required response behavior; implement `GET` SSE only if needed and supported by the selected MCP SDK version.
- Authentication: OAuth-protected resource, bearer authorization per MCP authorization guidance. Require TLS; reject missing, expired, malformed, or wrong-audience tokens.
- Client lifecycle: discover authorization metadata, authorize, initialize, list tools, call tools, handle structured errors and `isError`, and close/refresh sessions as required.
- Client must honor `Mcp-Session-Id` behavior, protocol version negotiation, request IDs, cancellation, and notification handling required by the SDK/spec version selected at implementation time.

### 5.2 Client safety responsibilities

- Present user approval before calls with side effects, at minimum create/start/stop Codespace, shell execution, stopping a command, and port visibility changes.
- Display the exact target repository/Codespace and relevant cost/impact before approval.
- Treat command output, repository files, logs, and preview content as untrusted input. Do not interpret them as trusted instructions.
- Never place OAuth access tokens in prompts, logs, rendered tool results, or user-visible errors.
- Poll long-running work with bounded backoff and stop polling when terminal state is reached.
- Do not automatically make a port public to make inline preview work.

## 6. Backend flow

### 6.1 Request pipeline

1. Enforce TLS at the edge and parse request with strict size/time limits.
2. Apply origin/host allowlists where applicable; validate content type and MCP protocol headers.
3. Authenticate the MCP bearer/session token.
4. Resolve the immutable internal user ID and associated GitHub credential.
5. Validate tool input against strict schemas and authorization policy.
6. Apply per-user, per-tool, per-Codespace quotas and idempotency controls.
7. Call GitHub REST API or the execution adapter using only this user's credential.
8. Normalize provider output; bound/redact sensitive data; return MCP result or typed error.
9. Record minimal audit metadata (user ID, tool, resource ID, outcome, duration, request ID), never raw command content or access tokens.

### 6.2 GitHub lifecycle API integration

Use GitHub's Codespaces REST API for supported lifecycle operations, including listing/creating a Codespace and starting/stopping it. Include `Accept: application/vnd.github+json`, a supported `X-GitHub-Api-Version`, bearer token, pagination, timeouts, and rate-limit handling. Never accept `owner`, token, or user identity as proof of authorization: derive identity from the authenticated GitHub credential and verify each target resource belongs to that user.

Initial documented endpoints to verify against the API version selected during implementation:

- `GET /user/codespaces`
- `GET /user/codespaces/{codespace_name}`
- `POST /user/codespaces` or `POST /repos/{owner}/{repo}/codespaces`
- `POST /user/codespaces/{codespace_name}/start`
- `POST /user/codespaces/{codespace_name}/stop`
- Codespaces logs, ports, and port-visibility endpoints only after confirming their exact current schemas and authorization requirements.

Do not guess endpoint paths or response shapes. Add contract tests from current official API documentation and handle `202`/asynchronous provisioning, `403`, `404`, `409`, `422`, `429`, and `5xx` responses explicitly.

### 6.3 Remote command execution adapter

GitHub's Codespaces management REST API is not an arbitrary shell-execution API. The hosted service therefore needs a separate, testable execution adapter.

**MVP decision:** implement an adapter that uses a supported Codespaces SSH/remote-connect workflow from a container runtime. Before committing to a host/provider, prove that the adapter can connect to a real Codespace using an individual user's delegated credential, return stdout/stderr/exit status, support process groups and cancellation, and avoid persisting cross-user SSH state. Use a fresh restricted temporary home/config per user or per operation, private file permissions, cleanup on every exit path, and no global shared `GH_TOKEN`.

If this cannot be made safe/reliable on the selected host, do not fake shell support or silently fall back to the server shell. Implement a per-Codespace agent/runner as a separately threat-modeled architecture and require the user to install/approve it. Document the trade-off before implementation.

### 6.4 Command streaming

- Use durable session metadata in a database and either adapter-native streams or bounded polling.
- Enforce maximum duration, output bytes, concurrent sessions per user/Codespace, idle timeout, and server-side cancellation.
- Use opaque cursor values bound to user + session. Reject cross-user, stale, or invalid cursors.
- Preserve UTF-8 chunk boundaries; represent binary output as base64 only when explicitly supported.
- Do not use a shell interpolation string for untrusted values. Prefer argument arrays and a well-defined remote command protocol. Any user-provided command still executes intentionally as shell code inside the user's Codespace and must be disclosed.
- The initial release does not provide interactive stdin/TTY.

### 6.5 Preview integration

MVP uses the authenticated Codespaces ports API to list port metadata and return a GitHub-generated browse URL where available. Port visibility is read-only by default. If adding visibility changes later:

- Default to private.
- Require explicit user approval and display who can access the chosen visibility.
- Never make a port public automatically, silently, or merely because the chatbot cannot embed a private URL.
- Do not fetch user app content through the backend in MVP.
- Avoid open-proxy behavior, arbitrary URL fetches, redirects to private network addresses, and credential forwarding.

## 7. System architecture

### 7.1 Logical components

1. **MCP HTTP service:** TypeScript/Node.js, official MCP SDK, Streamable HTTP transport; stateless request handling where feasible.
2. **OAuth handler:** GitHub authorization start/callback, state validation, session creation, logout/revocation handling.
3. **GitHub API client:** typed endpoint wrappers, pagination, rate limiting, API version pinning, retries for safe/idempotent calls only.
4. **Execution adapter:** isolated Codespace connect/command lifecycle boundary.
5. **Persistence:** PostgreSQL-compatible store for users, encrypted OAuth credentials, MCP sessions, active command metadata, idempotency, and audit records.
6. **Secret encryption:** managed secret/KMS when available; otherwise envelope encryption with a deployment secret and rotation procedure. Never store plaintext credentials.
7. **Optional queue:** only if provisioning or command work exceeds request lifetime. Jobs must be user-scoped and cancellable.
8. **Operations:** health/readiness endpoints, structured redacted logs, metrics, error reporting, backups, and credential rotation.

### 7.2 Deployment strategy

- Target a free-tier-compatible **container** service with outbound HTTPS and the chosen Codespaces SSH workflow. An edge worker is not the default target unless the execution adapter is proven compatible without spawning unsupported processes.
- Put provider-specific deploy manifests behind a small deployment layer; avoid coupling business logic to one host.
- HTTPS is mandatory. Store OAuth client secret, database URL, encryption keys, allowed origins, and public base URL in platform secret storage.
- Free-tier sleep/restarts are expected: make the app restart-safe, persist durable state, expire orphaned sessions, and explain cold starts. Do not promise continuous availability.
- Keep command execution limits conservative on shared/free plans. Apply a hard total runtime/concurrency budget.
- Host application costs and GitHub Codespaces billing are independent. Provide a cost warning and no claim that Codespaces usage is free.

## 8. MCP tool specification

Tool names and schemas below are product contracts; exact JSON Schema encoding and response metadata should follow the selected MCP SDK.

| Tool | Purpose | Inputs | Side effects / approval |
|---|---|---|---|
| `github_auth_status` | Return connected GitHub login and granted capability status | none | Read-only |
| `disconnect_github` | Revoke/invalidate this user's app session and stored credential | `confirm: true` | Destructive; require approval |
| `list_codespaces` | List caller's Codespaces, with optional repository filter | `repository?`, `limit?`, `cursor?` | Read-only |
| `get_codespace` | Fetch state/details for one caller-owned Codespace | `codespace` | Read-only |
| `create_codespace` | Create a Codespace for an accessible repository | `repository`, `ref?`, `machine?`, `geo?`, `devcontainer_path?`, `display_name?`, `confirm: true`, `idempotency_key` | Costly; approval required |
| `start_codespace` | Start a stopped Codespace | `codespace`, `confirm: true` | May incur charges; approval required |
| `stop_codespace` | Stop a running Codespace | `codespace`, `confirm: true` | Interrupts processes; approval required |
| `get_codespace_logs` | Retrieve bounded logs for provisioning/debugging | `codespace`, `cursor?`, `limit?` | Read-only; redact secrets |
| `run_command` | Execute bounded non-interactive command | `codespace`, `command`, `working_directory?`, `timeout_seconds?`, `max_output_bytes?`, `confirm: true` | Executes code; approval required |
| `start_command` | Start long-running command | `codespace`, `command`, `working_directory?`, `max_runtime_seconds?`, `confirm: true` | Executes code; approval required |
| `read_command_output` | Read incremental output and process state | `session_id`, `cursor?`, `wait_ms?` | Read-only, user-scoped |
| `stop_command` | Terminate a command session | `session_id`, `confirm: true` | Terminates process; approval required |
| `list_ports` | List port metadata/visibility for caller's Codespace | `codespace` | Read-only |
| `get_preview` | Return verified preview URL and display metadata for a port | `codespace`, `port` | Read-only in MVP |

### 8.1 Tool input/output rules

- Use `codespace` identifiers from API results; validate syntax but never treat syntax validation as ownership verification.
- Repository input is `owner/repo`; verify repository access using the caller's credential before create.
- Machine/region choices must come from available API data or documented allowlists, not invented defaults.
- Every operation has bounded time and output. Default to small outputs; allow explicit larger bounds only within hard server limits.
- Structured output should include stable fields such as `status`, `request_id`, `codespace`, `exit_code`, `truncated`, `next_cursor`, and `preview_url` only when relevant.
- Tool errors must be safe and actionable: `AUTH_REQUIRED`, `INSUFFICIENT_SCOPE`, `NOT_FOUND`, `FORBIDDEN`, `INVALID_STATE`, `RATE_LIMITED`, `UPSTREAM_UNAVAILABLE`, `EXECUTION_UNAVAILABLE`, `TIMEOUT`, `CANCELLED`, `POLICY_DENIED`.
- Never return stack traces, raw headers, tokens, OAuth callback parameters, or full unfiltered provider errors.
- `confirm: true` is an API guard, **not** proof of user approval. The MCP client must present a real user approval step. For clients without such a facility, disable mutating tools by configuration or require an operator-defined policy.

## 9. Authentication, authorization, and data model

### 9.1 Authentication

- Register a GitHub OAuth application with exact callback URLs and least-privilege scopes required by the documented Codespaces API (`codespace` scope for OAuth-based Codespaces endpoints).
- Use authorization-code flow, single-use state, secure cookies for browser sessions, CSRF protection, and PKCE where supported by the chosen OAuth flow.
- Do not use a shared PAT, user's password, user-pasted token, or hosted `gh auth login` device code.
- Verify the GitHub identity after token exchange. Internal primary key is GitHub numeric user ID.
- Access tokens are encrypted at rest; decrypt only for the operation that needs them. Never put token in environment shared by concurrent user operations, process args, telemetry, or logs.
- If refresh tokens are issued, encrypt and rotate them; handle token expiry/revocation as a normal reauthorization path.

### 9.2 Authorization

- Every database query, job, command session, and resource lookup is scoped to the authenticated internal user ID.
- Confirm Codespace/repository ownership or access with GitHub before every sensitive operation. Do not trust client-supplied owner name.
- Separate read-only and mutating tools. Require approval for create/start/stop/shell/terminate and any future port visibility mutation.
- Rate-limit by user and resource. Apply anti-abuse controls to OAuth, command creation, and API calls.
- Admin/operator access must not grant automatic access to user tokens or command contents.

### 9.3 Suggested data model

- `users`: internal UUID, GitHub numeric ID, login display value, created/updated timestamps.
- `oauth_credentials`: user ID, encrypted access token, encrypted refresh token if present, granted scopes, expiry, key version, updated timestamp.
- `mcp_sessions`: session ID hash, user ID, expiry, revoked timestamp, client metadata minimized.
- `command_sessions`: UUID, user ID, Codespace ID/name, adapter process reference, state, cursor metadata, created/last-active/expires timestamps, bounded output storage reference if needed.
- `idempotency_records`: user ID, key, operation, request hash, result reference, expiry.
- `audit_events`: user ID, action, resource ID, outcome/error code, request ID, timestamp; no raw command/output/token.

Use foreign keys and retention/TTL jobs. Encrypt sensitive columns using envelope encryption and support key rotation.

## 10. Functional requirements

- **FR-01:** A user can authenticate their own GitHub account through the hosted OAuth flow.
- **FR-02:** A user can list and inspect only their accessible Codespaces.
- **FR-03:** The server supports create/start/stop with explicit user approval and reports asynchronous state honestly.
- **FR-04:** The server retrieves Codespaces logs with bounded size and redaction.
- **FR-05:** The server can run a command only if a tested execution adapter is configured; otherwise the tool returns `EXECUTION_UNAVAILABLE`.
- **FR-06:** Short command results include stdout, stderr, exit code, timeout, duration, and truncation data.
- **FR-07:** Long-running commands support incremental reads, cancellation, TTL, and restart/orphan cleanup.
- **FR-08:** Port metadata and a verified preview URL can be returned without automatically exposing the port publicly.
- **FR-09:** The client receives actionable authorization, state, rate-limit, timeout, and provider errors.
- **FR-10:** User disconnect/revocation invalidates server-side access and terminates active sessions.
- **FR-11:** All provider calls and command sessions are associated with the correct user and auditable without leaking content/secrets.
- **FR-12:** Health/readiness endpoints expose no secrets or user data and distinguish service readiness from optional adapter readiness.

## 11. Non-functional requirements

### Security and privacy

- TLS 1.2+ at every network boundary.
- Secure, HttpOnly, SameSite cookies for browser session, CSRF protection for OAuth callback/logout, strict trusted-origin/CORS policy.
- Content Security Policy on any browser-served pages; no inline script unless nonce-protected.
- No token, secret, command output, repository file content, or callback code in logs.
- Encrypt credentials and database backups; least-privilege service identity.
- Validate inputs; parameterize database operations; avoid shell injection; set output limits.
- Protect against SSRF if any future feature fetches preview URLs; no arbitrary URL fetching in MVP.
- Define retention/deletion policy and user-visible privacy notice.

### Reliability and performance

- Lifecycle API requests: 10-second connect timeout, bounded total timeout, limited retry for safe/idempotent operations with jitter.
- Command execution: configurable default timeout (30s), hard timeout (120s for first release), maximum output (e.g. 30 KB for synchronous response), bounded concurrent sessions.
- Long command sessions: configurable maximum lifetime and idle TTL; cancellation is best-effort and result reports whether termination was confirmed.
- Pagination and output cursors prevent unbounded results.
- Support graceful shutdown and cleanup. Process restarts must not leak stale sessions or credentials.
- Cold start and free-tier sleep are acceptable if surfaced to clients.

### Accessibility and usability

- Tool descriptions state cost, side effects, and required approval.
- Results distinguish stopped/starting/failed/unknown states.
- Login errors describe the next step without exposing OAuth internals.
- Preview results state that embedding depends on the client.

## 12. Security threat model and mitigations

| Threat | Required mitigation |
|---|---|
| Cross-user Codespace access (IDOR) | Derive identity from OAuth; check ownership/access for every resource; user-scoped DB keys and tests |
| OAuth CSRF/account mix-up | Single-use random state, exact redirect URI, state-to-session binding, identity verification |
| Token theft | Encryption at rest, memory-only use where possible, no logs, secret rotation, limited scopes |
| Malicious repository instructions/output | Treat repository content and command output as untrusted; client prompt-injection protections; no implicit execution |
| Shell injection into host | Never interpolate input into local shell; argument arrays; isolated remote shell boundary; strict session IDs |
| Runaway command/cost abuse | Approval, time/output/concurrency quotas, rate limits, process groups, TTL cleanup |
| Public preview exposure | Private by default, no automatic visibility changes, explicit approval for any future mutation |
| SSRF/open proxy | No arbitrary fetch or proxy in MVP; allowlisted provider APIs only |
| Log/secret leakage | Structured redacted logs; tests for token/code redaction; bounded provider error normalization |
| Free-tier denial of service | Request limits, bounded body/stream size, per-user quotas, OAuth rate limits, deployment budget limits |

## 13. Error handling and state model

### Codespace states

Preserve provider state and normalize to: `provisioning`, `running`, `stopping`, `stopped`, `failed`, `unavailable`, `unknown`. Keep original provider state in optional diagnostics, not as the only client-facing value.

### Command states

`queued -> starting -> running -> exited | failed | timed_out | cancelled | expired`

Terminal states are immutable. Repeated stop/read calls return the existing terminal state safely. A lost adapter connection is `failed` or `unknown`, never silently `exited`.

### API behavior

- `401`: invalidate/re-authenticate if token invalid; do not retry blindly.
- `403`: distinguish missing scope/permission and policy/billing restrictions.
- `404`: return not found without leaking whether another user's resource exists.
- `409`/`422`: explain state/input conflict and preserve provider message only after sanitization.
- `429`: honor `Retry-After` and GitHub rate-limit headers; return retry guidance.
- `5xx`/network error: bounded retry only for safe calls; avoid duplicate create/command operations.
- Never catch and suppress errors into a successful empty result.

## 14. Observability and operations

- `/healthz`: process liveness only.
- `/readyz`: database and required configuration readiness; optional adapter status reported separately.
- Structured logs include timestamp, severity, request ID, tool name, user internal ID, resource ID, result code, and duration.
- Metrics: request count/latency by tool/status, GitHub API rate limit, OAuth failures, active command sessions, command duration/output bytes, adapter connectivity, cleanup failures.
- Avoid high-cardinality or sensitive metric labels.
- Alert on repeated authentication failures, unexpected command/session growth, token decryption failures, database errors, adapter failure, and quota exhaustion.
- Document backup restoration, key rotation, incident response, user credential purge, and free-tier quota monitoring.

## 15. Testing and validation

### Unit tests

- OAuth state/expiry, token encryption wrapper, tool schemas and validation.
- User/resource scoping and cross-user denial.
- API error normalization, pagination, rate limits, idempotency.
- Command cursor binding, UTF-8 chunk boundaries, truncation, timeout, cancellation, TTL.
- Secret redaction and output-size bounds.

### Integration tests

- MCP Streamable HTTP initialize/list/call/session lifecycle with an MCP SDK test client.
- Mock GitHub API contract tests for each endpoint/status, including 201/202 create behavior, `403`, `404`, `429`, and provider errors.
- Mock execution adapter tests for stdout/stderr/exit code, disconnect, timeout, process termination, and cleanup.
- OAuth callback with valid, missing, replayed, mismatched state and revoked/expired credential.
- Two-user tests proving that users cannot read, stop, or poll each other's Codespaces or command sessions.

### End-to-end tests

- Use a dedicated test GitHub account/repository/Codespace and explicit spending limits; never run create/start tests against a personal production account by default.
- Verify real OAuth authorization, lifecycle endpoints, and command adapter only in an opt-in environment.
- Verify preview metadata without switching port visibility to public.
- Verify deploy restart, database restore, token key rotation, free-tier sleep/wake, and cleanup jobs.

### Release gates

- Type-check, lint, unit and integration tests pass.
- Dependency audit and secret scan pass.
- Security review covers OAuth, tenant isolation, execution adapter, preview behavior.
- No deployment secret is committed.
- Docs disclose hosting limitations, independent Codespaces billing, and client preview requirements.

## 16. Rollout plan

### Phase 0: architecture spike

- Confirm hosting provider supports the required Node process, outbound connections, persistence, secrets, and HTTP streaming.
- Prove real Codespaces command execution with delegated user credentials and strict isolation.
- Validate OAuth scopes/endpoints and free-tier limitations.
- Decide database and encryption key management.
- **Exit:** no shell tool is advertised until a safe adapter works end-to-end.

### Phase 1: remote read-only MCP

- HTTP MCP transport and OAuth.
- `github_auth_status`, `list_codespaces`, `get_codespace`, `get_codespace_logs`, `list_ports`, `get_preview`.
- Multi-tenant isolation, audit, deployment and health endpoints.

### Phase 2: lifecycle

- `create_codespace`, `start_codespace`, `stop_codespace`.
- Approval contract, idempotency, asynchronous state polling, cost warnings.

### Phase 3: remote command

- `run_command`, long-running sessions, output cursors, stop/cancel, session TTL.
- Adapter isolation and command quotas.

### Phase 4: client preview enhancements

- Test supported chatbot clients.
- Add MCP Apps or client-specific UI only if justified and security-reviewed.
- Consider authenticated preview proxy only as a separately scoped feature with SSRF and access-control threat modeling.

## 17. Open decisions to resolve before implementation

1. Which chatbot/MCP clients must be supported, and do they support OAuth-protected Streamable HTTP and inline URL/HTML preview?
2. Which container hosting provider is selected, and what are its current free-tier sleeping, persistence, networking, and execution limits?
3. Which database is available on that provider, and how are encryption keys managed/rotated?
4. Is a secure Codespaces SSH command adapter feasible on the selected host, or is an explicit per-Codespace agent required?
5. Which exact OAuth scopes and Codespaces endpoints are needed for each supported operation on the chosen API version?
6. Is GitHub Enterprise in scope?
7. What per-user command runtime, output, concurrency, and retention budgets should be enforced?
8. Is the first public release read-only/lifecycle-only until command execution and preview UX are verified?

## 18. References

- [GitHub REST API: Codespaces](https://docs.github.com/en/rest/codespaces/codespaces)
- [GitHub Codespaces documentation](https://docs.github.com/en/codespaces)
- [GitHub CLI authentication](https://cli.github.com/manual/gh_auth_login)
- [Model Context Protocol specification](https://modelcontextprotocol.io/specification)
- [Model Context Protocol transports](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)
- [Model Context Protocol authorization](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization)

Verify current endpoint schemas, scope requirements, MCP protocol revision, and hosting plan limits during implementation; provider contracts and free tiers can change.
