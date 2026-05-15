# foundry-mcp-adapter

MCP server proxy that wraps Dynamics 365 MCP so Azure Foundry prompt agents can connect using API-key authentication. The proxy handles the downstream OAuth2 client-credentials flow transparently.

## Why this exists

Azure Foundry prompt agents cannot connect directly to Dynamics 365 MCP because OAuth2 connections are blocked by feature flag:
> _Connection 'SalesHubMCP' uses OAuth2 which is not allowed by feature flag._

This proxy exposes an API-key-protected MCP endpoint that Foundry accepts, while handling OAuth2 downstream.

## Architecture

```
Foundry Prompt Agent
       │
       │  MCP request + x-api-key header
       ▼
┌─────────────────────────────┐
│  MCP Proxy (Container Apps) │
│  - Validate x-api-key       │
│  - Acquire OAuth2 token      │
│    (cached, client-creds)   │
│  - Forward to D365 MCP      │
└─────────────────────────────┘
       │
       │  MCP request + Bearer token
       ▼
┌─────────────────────────────┐
│  Dynamics 365 MCP (external)│
└─────────────────────────────┘
```

**Azure resources provisioned:**

| Resource | Purpose | SKU |
|----------|---------|-----|
| Container Apps | Host the proxy | Consumption (scales to zero) |
| Container Registry | Store Docker image | Basic |
| Key Vault | Store secrets (API key, OAuth creds) | Standard |
| Log Analytics | Container + app logs | Pay-as-you-go |
| Application Insights | APM + distributed tracing | Pay-as-you-go |
| Managed Identity | Container App → Key Vault (no stored creds) | System-assigned |

---

## Prerequisites

- [Azure Developer CLI (azd)](https://learn.microsoft.com/azure/developer/azure-developer-cli/install-azd) ≥ 1.9
- [Docker](https://docs.docker.com/get-docker/) (for local build / `azd up`)
- An Azure subscription with Contributor rights
- An Entra ID app registration with client credentials for Dynamics 365 MCP

---

## Quick start

### 1 — Clone and initialise AZD environment

```bash
git clone https://github.com/duongthaiha/foundry-mcp-adapter.git
cd foundry-mcp-adapter
azd init -e dev
```

AZD creates `.azure/dev/` to hold environment state. It never touches source code.

### 2 — Set the Azure subscription and region

```bash
azd env set AZURE_SUBSCRIPTION_ID 6372dff5-b3ec-4613-bd5d-26767f57b729
azd env set AZURE_LOCATION eastus
```

### 3 — Set non-secret runtime configuration

```bash
# Entra ID token endpoint for the tenant that owns the D365 app registration
azd env set OAUTH_TOKEN_URL "https://login.microsoftonline.com/<tenant-id>/oauth2/v2.0/token"

# OAuth2 scope for the D365 MCP resource
azd env set OAUTH_SCOPE "https://<your-d365-org>.api.crm.dynamics.com/.default"

# Full URL of the upstream Dynamics 365 MCP server
azd env set DOWNSTREAM_MCP_URL "https://<your-d365-org>.api.crm.dynamics.com/mcp"
```

### 4 — Set secrets (written to Key Vault during provisioning)

```bash
# Static key Foundry will send in the x-api-key header
azd env set MCP_API_KEY_VALUE "<generate-a-strong-random-key>"

# App registration credentials for downstream OAuth2
azd env set OAUTH_CLIENT_ID_VALUE "<app-registration-client-id>"
azd env set OAUTH_CLIENT_SECRET_VALUE "<app-registration-client-secret>"
```

> **Security note:** These values are written to Key Vault secrets during `azd provision`. They are never stored in source control. The Container App reads them at runtime via managed identity — no credentials are stored in the container environment directly.

### 5 — Provision infrastructure and deploy

```bash
azd up
```

This runs:
1. `azd provision` — creates all Azure resources via `infra/main.bicep`
2. `azd deploy` — builds the Docker image, pushes to ACR, updates the Container App

After completion, AZD prints the public MCP endpoint:

```
CONTAINER_APP_FQDN = ca-mcp-proxy-<token>.eastus.azurecontainerapps.io
```

---

## Configuring Foundry to use the proxy

1. In Azure AI Foundry, create an **api_key project connection**:
   - **URL:** `https://<CONTAINER_APP_FQDN>`
   - **API key:** the value you set for `MCP_API_KEY_VALUE`

2. Add an `MCPTool` to your prompt agent:

   ```python
   from azure.ai.projects.models import MCPTool

   mcp_tool = MCPTool(
       server_label="dynamics365-mcp",
       server_url="https://<CONTAINER_APP_FQDN>",
       project_connection_id="<your-connection-id>",
       require_approval="always",
   )
   ```

3. Foundry sends the API key in the `x-api-key` header. The proxy validates it, acquires an OAuth2 token for D365, and forwards the MCP call.

---

## Updating secrets after deployment

If you need to rotate a secret (e.g., the OAuth2 client secret), update it in Key Vault and the Container App will pick it up on its next revision:

```bash
# Option A — update via azd env set + re-provision
azd env set OAUTH_CLIENT_SECRET_VALUE "<new-secret>"
azd provision

# Option B — update directly in Key Vault
az keyvault secret set \
  --vault-name "$(azd env get-values | grep AZURE_KEY_VAULT_NAME | cut -d= -f2)" \
  --name oauth-client-secret \
  --value "<new-secret>"
# Then redeploy to create a new revision that picks up the updated secret
azd deploy
```

---

## Local development

```bash
cp .env.example .env
# Edit .env with real values (never commit this file)
npm install
npm run dev
```

The server listens on `http://localhost:3000`. Test the health endpoint:

```bash
curl http://localhost:3000/health
```

---

## Environment variable reference

| Variable | Source | Description |
|----------|--------|-------------|
| `PORT` | Default `3000` | HTTP listen port |
| `NODE_ENV` | Bicep (`production`) | Node environment |
| `MCP_API_KEY` | Key Vault secret | Expected `x-api-key` value for inbound auth |
| `OAUTH_TOKEN_URL` | Bicep param / env | OAuth2 token endpoint |
| `OAUTH_CLIENT_ID` | Key Vault secret | App registration client ID |
| `OAUTH_CLIENT_SECRET` | Key Vault secret | App registration client secret |
| `OAUTH_SCOPE` | Bicep param / env | OAuth2 scope for D365 MCP resource |
| `DOWNSTREAM_MCP_URL` | Bicep param / env | Dynamics 365 MCP server URL |
| `APPLICATIONINSIGHTS_CONNECTION_STRING` | Bicep output | App Insights telemetry connection |

---

## Infrastructure files

| File | Purpose |
|------|---------|
| `azure.yaml` | AZD service definition |
| `infra/main.bicep` | Bicep template — all Azure resources |
| `infra/main.parameters.json` | Parameter file (values injected from AZD env) |
| `infra/abbreviations.json` | Resource name prefix conventions |

---

## CI/CD

Generate a GitHub Actions pipeline with:

```bash
azd pipeline config
```

This creates `.github/workflows/azure-dev.yml` with separate provision and deploy jobs.

---

## Troubleshooting

| Symptom | Likely cause | Fix |
|---------|--------------|-----|
| `401 Unauthorized` from proxy | Wrong or missing `x-api-key` | Verify the key in Foundry connection matches `MCP_API_KEY` in Key Vault |
| `502` / proxy timeout | D365 MCP unreachable | Check `DOWNSTREAM_MCP_URL` and network connectivity |
| Container App not starting | Key Vault secret refs failing | Ensure managed identity has `Key Vault Secrets User` role (`azd provision` handles this) |
| `Invalid tool schema` in Foundry | MCP schema uses `anyOf`/`allOf` | Update D365 MCP schema to use simple types |
| 100-second timeout in Foundry | Slow tool execution | Optimise proxy or break large operations into smaller MCP calls |

---

## Known Foundry limitations

- Foundry Agent Service accepts **remote** MCP endpoints only (no localhost)
- **100-second timeout** for non-streaming MCP tool calls
- **Network-secured Foundry** cannot reach private MCP servers — the Container App must have a public external ingress (configured by default in this setup)
