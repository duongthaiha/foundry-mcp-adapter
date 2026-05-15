// foundry-mcp-adapter — Azure infrastructure
// Provisions all Azure resources needed to run the MCP proxy on Container Apps.
//
// Deploy with:  azd provision
// Full deploy:  azd up

targetScope = 'resourceGroup'

// ── Parameters ───────────────────────────────────────────────────────────────

@minLength(1)
@maxLength(64)
@description('AZD environment name (maps to AZURE_ENV_NAME)')
param environmentName string

@minLength(1)
@description('Azure region for all resources (maps to AZURE_LOCATION)')
param location string = resourceGroup().location

// Non-secret runtime configuration — set via `azd env set` before provisioning

@description('OAuth2 token endpoint URL for Dynamics 365 MCP (e.g. https://login.microsoftonline.com/<tenant>/oauth2/v2.0/token)')
param oauthTokenUrl string = ''

@description('OAuth2 scope for Dynamics 365 MCP (e.g. https://<org>.api.crm.dynamics.com/.default)')
param oauthScope string = ''

@description('Dynamics 365 MCP server URL (e.g. https://<org>.api.crm.dynamics.com/mcp)')
param downstreamMcpUrl string = ''

// Secrets — set via `azd env set <PARAM_NAME> <value>` before provisioning.
// These are written to Key Vault and never stored in source control.

@secure()
@description('API key for inbound MCP authentication — set via: azd env set MCP_API_KEY_VALUE <value>')
param mcpApiKeyValue string = ''

@secure()
@description('OAuth2 client ID — set via: azd env set OAUTH_CLIENT_ID_VALUE <value>')
param oauthClientIdValue string = ''

@secure()
@description('OAuth2 client secret — set via: azd env set OAUTH_CLIENT_SECRET_VALUE <value>')
param oauthClientSecretValue string = ''

// ── Variables ────────────────────────────────────────────────────────────────

// Short alphanumeric suffix for globally unique resource names
var resourceToken = take(toLower(uniqueString(subscription().id, resourceGroup().id, environmentName)), 6)

var tags = {
  'azd-env-name': environmentName
  project: 'foundry-mcp-adapter'
}

// ACR name: alphanumeric only, 5–50 chars
var acrName = take(replace('cr${environmentName}${resourceToken}', '-', ''), 50)

// Key Vault name: alphanumeric + hyphens, 3–24 chars
var kvName = take('kv-${environmentName}-${resourceToken}', 24)

// ── Log Analytics Workspace ───────────────────────────────────────────────────

resource logAnalytics 'Microsoft.OperationalInsights/workspaces@2022-10-01' = {
  name: 'log-${environmentName}-${resourceToken}'
  location: location
  tags: tags
  properties: {
    sku: {
      name: 'PerGB2018'
    }
    retentionInDays: 30
  }
}

// ── Application Insights ─────────────────────────────────────────────────────

resource appInsights 'Microsoft.Insights/components@2020-02-02' = {
  name: 'appi-${environmentName}-${resourceToken}'
  location: location
  kind: 'web'
  tags: tags
  properties: {
    Application_Type: 'web'
    WorkspaceResourceId: logAnalytics.id
  }
}

// ── Azure Container Registry (Basic) ─────────────────────────────────────────

resource containerRegistry 'Microsoft.ContainerRegistry/registries@2023-07-01' = {
  name: acrName
  location: location
  tags: tags
  sku: {
    name: 'Basic'
  }
  properties: {
    // Admin credentials disabled; Container App uses managed identity (AcrPull role)
    adminUserEnabled: false
  }
}

// ── Key Vault (Standard, RBAC, soft-delete + purge protection) ───────────────

resource keyVault 'Microsoft.KeyVault/vaults@2023-07-01' = {
  name: kvName
  location: location
  tags: tags
  properties: {
    sku: {
      family: 'A'
      name: 'standard'
    }
    tenantId: subscription().tenantId
    enableRbacAuthorization: true
    enableSoftDelete: true
    enablePurgeProtection: true
    softDeleteRetentionInDays: 7
  }
}

// Key Vault secrets — always created so Container App secret refs resolve.
// Placeholder values are overwritten by real values once set via azd env set.

resource secretMcpApiKey 'Microsoft.KeyVault/vaults/secrets@2023-07-01' = {
  parent: keyVault
  name: 'mcp-api-key'
  properties: {
    value: empty(mcpApiKeyValue) ? 'PLACEHOLDER-set-via-azd-env-set' : mcpApiKeyValue
  }
}

resource secretOauthClientId 'Microsoft.KeyVault/vaults/secrets@2023-07-01' = {
  parent: keyVault
  name: 'oauth-client-id'
  properties: {
    value: empty(oauthClientIdValue) ? 'PLACEHOLDER-set-via-azd-env-set' : oauthClientIdValue
  }
}

resource secretOauthClientSecret 'Microsoft.KeyVault/vaults/secrets@2023-07-01' = {
  parent: keyVault
  name: 'oauth-client-secret'
  properties: {
    value: empty(oauthClientSecretValue) ? 'PLACEHOLDER-set-via-azd-env-set' : oauthClientSecretValue
  }
}

// ── Container Apps Environment ────────────────────────────────────────────────

resource containerAppsEnv 'Microsoft.App/managedEnvironments@2023-05-01' = {
  name: 'cae-${environmentName}-${resourceToken}'
  location: location
  tags: tags
  properties: {
    appLogsConfiguration: {
      destination: 'log-analytics'
      logAnalyticsConfiguration: {
        customerId: logAnalytics.properties.customerId
        sharedKey: logAnalytics.listKeys().primarySharedKey
      }
    }
  }
}

// ── Container App ─────────────────────────────────────────────────────────────

resource containerApp 'Microsoft.App/containerApps@2023-05-01' = {
  name: 'ca-mcp-proxy-${resourceToken}'
  location: location
  // Tag consumed by `azd deploy` to identify which service maps to this resource
  tags: union(tags, { 'azd-service-name': 'mcp-proxy' })
  identity: {
    type: 'SystemAssigned'
  }
  properties: {
    environmentId: containerAppsEnv.id
    configuration: {
      ingress: {
        external: true
        targetPort: 3000
        transport: 'http'
        allowInsecure: false
      }
      // Pull images from ACR using the system-assigned managed identity (AcrPull role assigned below)
      registries: [
        {
          server: containerRegistry.properties.loginServer
          identity: 'system'
        }
      ]
      // Secret definitions — Key Vault refs resolved at runtime via managed identity
      secrets: [
        {
          name: 'mcp-api-key'
          keyVaultUrl: '${keyVault.properties.vaultUri}secrets/mcp-api-key'
          identity: 'system'
        }
        {
          name: 'oauth-client-id'
          keyVaultUrl: '${keyVault.properties.vaultUri}secrets/oauth-client-id'
          identity: 'system'
        }
        {
          name: 'oauth-client-secret'
          keyVaultUrl: '${keyVault.properties.vaultUri}secrets/oauth-client-secret'
          identity: 'system'
        }
      ]
    }
    template: {
      containers: [
        {
          name: 'mcp-proxy'
          // AZD overwrites this image reference on `azd deploy`
          image: '${containerRegistry.properties.loginServer}/mcp-proxy:latest'
          resources: {
            cpu: json('0.5')
            memory: '1Gi'
          }
          env: [
            {
              name: 'NODE_ENV'
              value: 'production'
            }
            {
              name: 'PORT'
              value: '3000'
            }
            {
              name: 'MCP_API_KEY'
              secretRef: 'mcp-api-key'
            }
            {
              name: 'OAUTH_TOKEN_URL'
              value: oauthTokenUrl
            }
            {
              name: 'OAUTH_CLIENT_ID'
              secretRef: 'oauth-client-id'
            }
            {
              name: 'OAUTH_CLIENT_SECRET'
              secretRef: 'oauth-client-secret'
            }
            {
              name: 'OAUTH_SCOPE'
              value: oauthScope
            }
            {
              name: 'DOWNSTREAM_MCP_URL'
              value: downstreamMcpUrl
            }
            {
              name: 'APPLICATIONINSIGHTS_CONNECTION_STRING'
              value: appInsights.properties.ConnectionString
            }
          ]
          probes: [
            {
              type: 'liveness'
              httpGet: {
                path: '/health'
                port: 3000
              }
              initialDelaySeconds: 10
              periodSeconds: 30
              failureThreshold: 3
            }
            {
              type: 'readiness'
              httpGet: {
                path: '/health'
                port: 3000
              }
              initialDelaySeconds: 5
              periodSeconds: 10
              failureThreshold: 3
            }
            {
              type: 'startup'
              httpGet: {
                path: '/health'
                port: 3000
              }
              initialDelaySeconds: 0
              periodSeconds: 10
              failureThreshold: 30
            }
          ]
        }
      ]
      scale: {
        minReplicas: 0
        maxReplicas: 3
      }
    }
  }
}

// ── Role Assignments ──────────────────────────────────────────────────────────

// AcrPull — allows Container App to pull images from ACR without admin credentials
var acrPullRoleId = '7f951dda-4ed3-4680-a7ca-43fe172d538d'

resource acrPullAssignment 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(containerRegistry.id, containerApp.id, acrPullRoleId)
  scope: containerRegistry
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', acrPullRoleId)
    principalId: containerApp.identity.principalId
    principalType: 'ServicePrincipal'
  }
}

// Key Vault Secrets User — allows Container App to read secrets from Key Vault
var kvSecretsUserRoleId = '4633458b-17de-408a-b874-0445c86b69e6'

resource kvSecretsUserAssignment 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(keyVault.id, containerApp.id, kvSecretsUserRoleId)
  scope: keyVault
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', kvSecretsUserRoleId)
    principalId: containerApp.identity.principalId
    principalType: 'ServicePrincipal'
  }
}

// ── Outputs ───────────────────────────────────────────────────────────────────

@description('Login server for the container registry')
output AZURE_CONTAINER_REGISTRY_ENDPOINT string = containerRegistry.properties.loginServer

@description('Key Vault URI')
output AZURE_KEY_VAULT_ENDPOINT string = keyVault.properties.vaultUri

@description('Key Vault name (for post-deploy secret updates)')
output AZURE_KEY_VAULT_NAME string = keyVault.name

@description('Application Insights connection string')
output APPLICATIONINSIGHTS_CONNECTION_STRING string = appInsights.properties.ConnectionString

@description('Image name used by AZD to push and update the Container App')
output SERVICE_MCP_PROXY_IMAGE_NAME string = '${containerRegistry.properties.loginServer}/mcp-proxy'

@description('Public FQDN of the deployed MCP proxy')
output CONTAINER_APP_FQDN string = containerApp.properties.configuration.ingress.fqdn
