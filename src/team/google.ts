import type { TeamConfig } from './config.ts';

export interface Endpoints {
  authorize: string;
  token: string;
  issuers: string[];
}

export const GOOGLE: Endpoints = {
  authorize: 'https://accounts.google.com/o/oauth2/v2/auth',
  token: 'https://oauth2.googleapis.com/token',
  issuers: ['https://accounts.google.com', 'accounts.google.com'],
};

export interface Identity {
  /** Google's own id for the account. Emails can change, this does not. */
  sub: string;
  email: string;
  name: string;
  refreshToken: string;
}

/** Sign-in was understood and turned down. The reason is safe to show. */
export class SignInRefused extends Error {
  reason: 'domain' | 'google';
  constructor(reason: 'domain' | 'google', message: string) {
    super(message);
    this.reason = reason;
  }
}

export class Google {
  #config: TeamConfig['google'];
  #redirect: string;
  #at: Endpoints;

  constructor(config: TeamConfig, endpoints: Endpoints = GOOGLE) {
    this.#config = config.google;
    this.#redirect = `${config.publicUrl}/auth/callback`;
    this.#at = endpoints;
  }

  signInUrl(state: string, nonce: string, challenge: string): string {
    const url = new URL(this.#at.authorize);
    url.search = new URLSearchParams({
      client_id: this.#config.clientId, redirect_uri: this.#redirect, response_type: 'code',
      scope: 'openid email profile', state, nonce, code_challenge: challenge, code_challenge_method: 'S256',
      // Only suggests the domain on Google's page. The check that counts is in `identify`.
      hd: this.#config.domain,
      // Google gives a refresh token only when it asks for consent, and the daily check needs one.
      access_type: 'offline', prompt: 'consent',
    }).toString();
    return url.toString();
  }

  async #token(form: Record<string, string>): Promise<{ status: number; body: any }> {
    const response = await fetch(this.#at.token, {
      method: 'POST', signal: AbortSignal.timeout(15_000),
      body: new URLSearchParams({ client_id: this.#config.clientId, client_secret: this.#config.clientSecret, ...form }),
    });
    return { status: response.status, body: await response.json().catch(() => ({})) };
  }

  /** Turns the code from a sign-in into a person of this company, or refuses. */
  async identify(code: string, verifier: string, nonce: string): Promise<Identity> {
    const { status, body } = await this.#token({
      grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: this.#redirect,
    });
    if (status !== 200 || !body.id_token) throw new SignInRefused('google', `Google answered ${status} ${body.error ?? ''}`);
    // The token came straight from Google over HTTPS in answer to our secret, which Google
    // accepts in place of checking its signature. Everything it claims is still checked.
    const claims = JSON.parse(Buffer.from(String(body.id_token).split('.')[1] ?? '', 'base64url').toString('utf8'));
    const valid = this.#at.issuers.includes(claims.iss) && claims.aud === this.#config.clientId
      && claims.exp * 1000 > Date.now() && claims.nonce === nonce && claims.sub;
    if (!valid) throw new SignInRefused('google', 'The sign-in token did not match this sign-in');
    if (String(claims.hd ?? '').toLowerCase() !== this.#config.domain || claims.email_verified !== true) {
      throw new SignInRefused('domain', 'Not an account of this company');
    }
    if (!body.refresh_token) throw new SignInRefused('google', 'Google sent no refresh token');
    return {
      sub: String(claims.sub), email: String(claims.email).toLowerCase(),
      name: String(claims.name ?? claims.email), refreshToken: body.refresh_token,
    };
  }

  /** `unknown` covers every failure that is not a clear refusal, such as Google being unreachable. */
  async stillAllowed(refreshToken: string): Promise<'yes' | 'no' | 'unknown'> {
    try {
      const { status, body } = await this.#token({ grant_type: 'refresh_token', refresh_token: refreshToken });
      if (status === 200) return 'yes';
      return status === 400 && body.error === 'invalid_grant' ? 'no' : 'unknown';
    } catch {
      return 'unknown';
    }
  }
}
