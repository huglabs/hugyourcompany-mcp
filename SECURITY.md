# MCP Server Security Model

## Transport Security Modes

The HugYourDocs MCP server supports STDIO, Streamable HTTP and a legacy SSE transport. SSE is deprecated and kept only for existing clients.

### STDIO Transport (Local/Development)

**Trust Model**: Implicit trust - assumes the calling process (Claude Desktop, CLI) has already authenticated the user.

**Security Features**:
- API key required (`HUGYOURCOMPANY_API_KEY`)
- Content filtering (sensitive data redaction)
- Audit logging
- No permission checks (relies on backend API key scopes)

**Use Case**: Local development, Claude Desktop integration

### SSE Transport (Remote, legacy)

**Trust Model**: Zero trust - every request must be authenticated and authorized.

**Security Features**:
- API key validation via internal endpoint
- Full team context extraction (userId, teamId, scopes)
- Scope enforcement per tool
- Permission checks before document operations
- Content filtering (sensitive data redaction)
- Audit logging with full context
- CORS restrictions
- Session timeout
- `/messages` only accepts a session whose owner (user and team) matches the token; otherwise 403 and an audit entry

**Use Case**: Cloud deployment, multi-tenant production environments

## Environment Variables

| Variable | Required | Description |
|----------|----------|-------------|
| `HUGYOURCOMPANY_API_KEY` | Yes | API key for backend communication |
| `MCP_INTERNAL_SERVICE_KEY` | Production | Service key for internal API calls (enables permission checks) |
| `INTERNAL_SERVICE_KEY` | Backend | Must match `MCP_INTERNAL_SERVICE_KEY` on Go backend |
| `MCP_CORS_ORIGINS` | Recommended | Allowed CORS origins (comma-separated) |
| `MCP_AUDIT_ENDPOINT` | Optional | Backend endpoint for audit log POST |
| `MCP_UNSAFE_MODEL_CONFIRM` | Never in production | Development only: trusts the model's own `confirm` argument. The server exits at startup if set in production |

## Permission Bypass Warning

If `MCP_INTERNAL_SERVICE_KEY` is not configured:
- Permission checks are **disabled**
- All operations are allowed
- A warning is logged on each permission check

This is intentional for backward compatibility with STDIO mode and development setups. **Always configure `MCP_INTERNAL_SERVICE_KEY` in production SSE deployments.** Without it the zero-trust model above does not hold.

## Document Creation Constraints

- All documents created via MCP are set to `draft` status (enforced server-side)
- Write and delete tools are exposed. Deleting or external: `delete_task`, `delete_document`, `delete_webhook`, `archive_session`, `cancel_org_invite`. External or costly: `execute_composio_tool`, `publish_portal_release`, `create_org_invite`, `create_webhook`, `generate_in_session`. All of them need human approval (see below)
- Edit permissions are checked before document creation (when collection_id provided)

## Human Approval

Destructive, external or costly tools are approved by the human through MCP elicitation, not by an argument the model fills in.

- The server asks the client with an `elicitation` request describing the tool and its (truncated, non-sensitive) parameters. Only an explicit accept with `approve: true` runs the action.
- Without elicitation support (the client does not advertise it, or the legacy SSE transport) these actions are refused by default. Use the web app instead.
- `confirm` and `approve_write` are no longer part of any tool schema and are never authority: the server discards them. For `execute_composio_tool`, `approve_write` sent to the backend is true only after human approval, and the backend alone decides whether a tool is a read or a write.
- `MCP_UNSAFE_MODEL_CONFIRM=true` restores the old behaviour of trusting the model's `confirm: true`. It is unsafe, for development only: it works solely with `NODE_ENV=development` or `NODE_ENV=test`, and the server exits at startup with any other value, including an unset `NODE_ENV`.
- Tools carry annotations: `readOnlyHint` (`list_*`), `destructiveHint` and `openWorldHint`, so clients can show the right prompt.

## Audit Logging

All tool calls and resource reads are logged with:
- Session ID
- User ID (SSE mode)
- Team ID (SSE mode)
- Tool name
- Resource ID
- Action type (read/write)
- Success/failure status
- Duration

Logs are written to stderr in structured JSON format and optionally POSTed to `MCP_AUDIT_ENDPOINT`.
