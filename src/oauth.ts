import { logger } from './logger';

export interface OAuthConfig {
  tokenUrl: string;
  clientId: string;
  clientSecret: string;
  scope?: string;
}

interface TokenResponse {
  access_token: string;
  expires_in: number;
  token_type?: string;
}

interface CachedToken {
  accessToken: string;
  /** Absolute epoch ms after which the token must be refreshed. */
  expiresAt: number;
}

/** Seconds before expiry to treat the token as expired and proactively refresh. */
const REFRESH_BUFFER_SECONDS = 60;

export class OAuthTokenManager {
  private cached: CachedToken | null = null;
  private inflight: Promise<string> | null = null;
  private readonly config: OAuthConfig;

  constructor(config: OAuthConfig) {
    this.config = config;
  }

  async getToken(): Promise<string> {
    if (this.cached && Date.now() < this.cached.expiresAt) {
      return this.cached.accessToken;
    }
    // Prevent multiple simultaneous token requests (stampede protection)
    if (!this.inflight) {
      this.inflight = this.fetchToken().finally(() => {
        this.inflight = null;
      });
    }
    return this.inflight;
  }

  private async fetchToken(): Promise<string> {
    logger.info('Fetching OAuth2 token', { tokenUrl: this.config.tokenUrl });

    const params = new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: this.config.clientId,
      client_secret: this.config.clientSecret,
    });
    if (this.config.scope) {
      params.set('scope', this.config.scope);
    }

    const response = await fetch(this.config.tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
    });

    if (!response.ok) {
      // Read body for context but do not log it (may contain sensitive details)
      await response.text().catch(() => undefined);
      throw new Error(`OAuth2 token request failed with status ${response.status}`);
    }

    const data = (await response.json()) as TokenResponse;

    if (!data.access_token) {
      throw new Error('OAuth2 response did not include access_token');
    }

    const expiresInMs = Math.max((data.expires_in - REFRESH_BUFFER_SECONDS) * 1000, 0);
    this.cached = {
      accessToken: data.access_token,
      expiresAt: Date.now() + expiresInMs,
    };

    logger.info('OAuth2 token acquired', { expiresIn: data.expires_in });
    return this.cached.accessToken;
  }

  /** Invalidate the cached token, forcing a fresh fetch on next call. */
  invalidate(): void {
    this.cached = null;
  }
}
