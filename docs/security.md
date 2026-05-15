# Security Architecture

**Project:** foundry-mcp-adapter  
**Last updated:** 2026-05-14T14:29:36.626+01:00  
**Author:** Trinity (Security/Auth)

---

## Overview

The MCP proxy sits between Azure Foundry prompt agents and Dynamics 365 MCP. It enforces two distinct auth boundaries:

| Boundary | Direction | Mechanism |
|----------|-----------|-----------|
| Inbound | Foundry → Proxy | Static API key (`x-api-key` header) |
| Downstream | Proxy → Dynamics 365 MCP | OAuth2 client credentials (Bearer token) |

All secrets are stored in Azure Key Vault and injected at runtime via Container Apps secret references and a system-assigned managed identity. No secret value is ever present in source code, container images, or deployment manifests.

---

## 1. Inbound API-Key Authentication

### How it works

Every request from a Foundry prompt agent must carry the header:

```
x-api-key: <secret-value>
```

The proxy middleware reads `MCP_API_KEY` from the environment (sourced from Key Vault at startup) and performs a constant-time comparison. Any request that:

- omits the header, or
- presents an incorrect key

receives an immediate `401 Unauthorized` response. The request is not forwarded to Dynamics 365 MCP.

### Deny-by-default posture

The middleware denies unless it can positively verify the key. There is no bypass, fallback, or "anonymous" mode. If `MCP_API_KEY` is not set in the environment at startup, the server refuses to start.

### Foundry `api_key` project connection setup

1. In Azure AI Foundry, create a project connection of type **API Key**.
2. Set the **Endpoint URL** to the deployed proxy URL (e.g., `https://mcp-proxy.<env>.azurecontainerapps.io`).
3. Set the **API Key** to the same secret value stored in Key Vault under `MCP_API_KEY`.
4. Reference this connection in your agent's `MCPTool` definition via `project_connection_id`.
5. Foundry will automatically inject the key as the `x-api-key` header on every MCP call.

> **Note:** Foundry prompt agents enforce OAuth2 connections via a feature flag that is currently restricted. The `api_key` connection type is the supported path for this integration.

---

## 2. Downstream OAuth2 Client Credentials

### Flow

```
Proxy
  │
  ├─► POST {OAUTH_TOKEN_URL}
  │     grant_type=client_credentials
  │     client_id={OAUTH_CLIENT_ID}
  │     client_secret={OAUTH_CLIENT_SECRET}
  │     scope={OAUTH_SCOPE}
  │
  ◄─── access_token + expires_in
  │
  ├─► [cache token until expires_in - 60s]
  │
  └─► MCP request to DOWNSTREAM_MCP_URL
        Authorization: Bearer {access_token}
```

### Token caching

Tokens are cached **in-memory** using the `expires_in` value returned by the token endpoint, with a 60-second safety buffer before expiry. This avoids a token request on every MCP call while ensuring stale tokens are never used.

Token cache state is local to the process. On container restart the cache is empty and a fresh token is acquired immediately.

### App registration requirements

The Entra ID app registration used for client credentials must have:

- An application permission (not delegated) scoped to the Dynamics 365 resource.
- Admin consent granted by a tenant administrator.
- No interactive sign-in requirement.

> **Escalation trigger:** If the Dynamics 365 MCP resource requires delegated (user-impersonation) permissions rather than application permissions, the client-credentials flow cannot be used. Escalate to the project owner before proceeding.

---

## 3. Secret Storage and Configuration

### Key Vault secrets

| Secret Name | Description | Sensitivity |
|-------------|-------------|-------------|
| `mcp-api-key` | Inbound API key validated by the proxy | High — treat as a bearer credential |
| `oauth-client-id` | Entra ID app registration client ID | Medium — not a secret alone, but limit exposure |
| `oauth-client-secret` | Entra ID app registration client secret | High — grants downstream D365 access |

### Key Vault configuration

- **SKU:** Standard
- **RBAC authorization model:** Enabled (not legacy access policies)
- **Soft delete:** Enabled
- **Purge protection:** Enabled (prevents accidental permanent deletion)
- **Access:** Container App system-assigned managed identity holds `Key Vault Secrets User` role scoped to the vault

### Container App secret references

Environment variables `MCP_API_KEY`, `OAUTH_CLIENT_ID`, and `OAUTH_CLIENT_SECRET` are bound to Key Vault secret URIs via Container Apps secret references. The runtime fetches the secret value at container startup; the value is **never** stored in the Bicep parameter files or `azure.yaml`.

### Local development

For local development, copy `.env.example` to `.env` and populate placeholders with your own development credentials. The `.env` file is listed in `.gitignore` and must never be committed.

---

## 4. Logging and Redaction

### What is logged (structured JSON to stdout)

- Request method, path, and status code
- Whether API-key validation passed or failed (no key value)
- Token cache hit/miss (no token value)
- Downstream MCP response status code
- Error types and sanitised messages

### What is never logged

| Data | Reason |
|------|--------|
| `x-api-key` header value | Credential — would expose the inbound key |
| `Authorization: Bearer …` value | Credential — access token |
| `client_secret` | Credential — OAuth2 secret |
| Full request/response bodies | May contain business data from D365 |
| Stack traces in production responses | Leaks internal structure to callers |

### Log format

All log entries are structured JSON with fields: `timestamp`, `level`, `message`, `requestId`, and contextual fields. This format is ingested directly by Log Analytics via the Container Apps log stream.

### Application Insights

Distributed request tracing is enabled via the Application Insights SDK using `APPLICATIONINSIGHTS_CONNECTION_STRING`. Traces include request duration and downstream call latency. Sensitive header values are excluded from trace payloads.

---

## 5. Key Rotation Guidance

### Inbound API key (`MCP_API_KEY`)

1. Generate a new key value (minimum 32 bytes, cryptographically random).
2. Add the new value to Key Vault as a new version of the `mcp-api-key` secret.
3. Update the Foundry project connection API key to the new value.
4. Restart the Container App revision to pick up the new Key Vault secret version. (Container Apps secret references do not auto-reload at runtime without a restart or new revision.)
5. Verify Foundry agents connect successfully.
6. Disable the old Key Vault secret version.

> **Zero-downtime rotation:** To rotate without downtime, deploy a new Container App revision with the new key version before decommissioning the old one, and update the Foundry connection to the new key before the old revision is removed.

### OAuth2 client secret (`OAUTH_CLIENT_SECRET`)

1. In the Entra ID app registration, create a new client secret. Note the new value — it is shown only once.
2. Store the new value in Key Vault as a new version of `oauth-client-secret`.
3. Restart the Container App revision (or deploy a new revision).
4. Verify downstream D365 MCP calls succeed.
5. In the app registration, delete the old client secret.

### Rotation schedule

| Secret | Recommended rotation interval |
|--------|-------------------------------|
| `MCP_API_KEY` | Every 90 days, or immediately on suspected compromise |
| `OAUTH_CLIENT_SECRET` | Per your organisation's Entra ID credential policy; typically every 6–12 months. Set an expiry date on the secret in Entra ID. |

---

## 6. Auth Failure Modes

| Failure | Behaviour | HTTP Status |
|---------|-----------|-------------|
| Missing `x-api-key` header | Reject immediately, log warning | 401 |
| Incorrect `x-api-key` value | Reject immediately, log warning | 401 |
| `MCP_API_KEY` env var missing at startup | Server refuses to start | — |
| OAuth2 token request fails (network) | Return MCP-compliant error to caller | 502 |
| OAuth2 token request fails (invalid credentials) | Return MCP-compliant error, log error (no secret value) | 502 |
| Downstream MCP returns 401/403 | Surface as MCP error, log status code | 502 |
| Downstream MCP timeout | Surface as MCP error | 504 |

All auth failures are logged at `warn` or `error` level. No sensitive values (keys, tokens, secrets) appear in log messages.

---

## 7. Security Decisions Reference

Team-relevant security decisions are documented in `.squad/decisions/inbox/trinity-security.md` and will be promoted to `.squad/decisions.md` after team review.
