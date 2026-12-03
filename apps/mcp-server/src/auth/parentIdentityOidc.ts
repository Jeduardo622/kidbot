import * as oidc from 'openid-client';
import { ControlError } from './controlHttp.js';

export interface ParentOidcSettings {
  issuer: string;
  clientId: string;
  clientSecret: string;
  /** Contracted, provider-specific user-verifying passkey/strong fallback claim values. */
  requiredAcr: string;
  requiredAmr: readonly string[];
}
export interface VerifiedParentIdentity {
  issuer: string;
  subject: string;
  verifiedEmail: string;
  authenticatedAtMs: number;
}
export interface LoginChallenge {
  state: string;
  nonce: string;
  verifier: string;
}
const discoveredProviders = new WeakSet<ManagedParentOidc>();
export const isDiscoveredParentProvider = (provider: ManagedParentOidc) => discoveredProviders.has(provider);
const localIssuer = (host: string): boolean =>
  host === 'localhost' ||
  host === '[::1]' ||
  host === '0.0.0.0' ||
  /^127\./.test(host) ||
  ['.localhost', '.invalid', '.test', '.example'].some((suffix) => host.endsWith(suffix));

/** No token persistence or refresh. The BFF uses short opaque Kidbot sessions. */
export class ManagedParentOidc {
  readonly issuer: string;
  readonly authorizationOrigin: string;
  constructor(
    private readonly configuration: oidc.Configuration,
    private readonly requiredAcr: string,
    private readonly requiredAmr: readonly string[],
  ) {
    const meta = configuration.serverMetadata();
    this.issuer = meta.issuer;
    if (
      !requiredAcr ||
      requiredAmr.length === 0 ||
      requiredAmr.some((s) => !s) ||
      !meta.response_modes_supported?.includes('form_post') ||
      !meta.code_challenge_methods_supported?.includes('S256') ||
      !meta.jwks_uri ||
      !meta.authorization_endpoint ||
      !meta.token_endpoint
    )
      throw new Error('Parent identity contract unavailable');
    oidc.enableNonRepudiationChecks(configuration);
    this.authorizationOrigin = new URL(meta.authorization_endpoint).origin;
  }
  async begin(callback: string) {
    const challenge = {
      state: oidc.randomState(),
      nonce: oidc.randomNonce(),
      verifier: oidc.randomPKCECodeVerifier(),
    };
    const authorizationUrl = oidc.buildAuthorizationUrl(this.configuration, {
      response_type: 'code',
      response_mode: 'form_post',
      scope: 'openid email',
      redirect_uri: callback,
      state: challenge.state,
      nonce: challenge.nonce,
      code_challenge_method: 'S256',
      code_challenge: await oidc.calculatePKCECodeChallenge(challenge.verifier),
      prompt: 'login',
      max_age: '0',
      acr_values: this.requiredAcr,
    }).href;
    return { challenge, authorizationUrl };
  }
  async complete(
    callback: string,
    form: URLSearchParams,
    challenge: LoginChallenge,
    createdAtMs: number,
    nowMs: number,
  ): Promise<VerifiedParentIdentity> {
    try {
      const result = await oidc.authorizationCodeGrant(
        this.configuration,
        new Request(callback, { method: 'POST', body: form }),
        {
          expectedState: challenge.state,
          expectedNonce: challenge.nonce,
          pkceCodeVerifier: challenge.verifier,
          idTokenExpected: true,
          maxAge: 300,
        },
      );
      const c = result.claims();
      const methods = c?.amr;
      if (
        !c ||
        c.iss !== this.issuer ||
        c.acr !== this.requiredAcr ||
        !Array.isArray(methods) ||
        !this.requiredAmr.every((method) => methods.includes(method)) ||
        typeof c.sub !== 'string' ||
        !c.sub.length ||
        c.sub.length > 255 ||
        typeof c.email !== 'string' ||
        c.email.length > 254 ||
        !/^[^\s@]+@[^\s@]+$/.test(c.email) ||
        c.email_verified !== true ||
        typeof c.auth_time !== 'number' ||
        !Number.isSafeInteger(c.auth_time) ||
        c.auth_time * 1000 < createdAtMs - 1000 ||
        c.auth_time * 1000 > nowMs + 1000 ||
        nowMs - c.auth_time * 1000 > 300000
      )
        throw new Error();
      return { issuer: c.iss, subject: c.sub, verifiedEmail: c.email, authenticatedAtMs: c.auth_time * 1000 };
    } catch {
      throw new ControlError(401, 'authentication_required');
    }
  }
}

/** The deployment entry point accepts only reviewed managed HTTPS issuer metadata. */
export async function discoverManagedParentOidc(settings: ParentOidcSettings): Promise<ManagedParentOidc> {
  const issuer = new URL(settings.issuer);
  if (
    issuer.protocol !== 'https:' ||
    localIssuer(issuer.hostname) ||
    issuer.username ||
    issuer.password ||
    issuer.search ||
    issuer.hash ||
    !settings.clientId ||
    !settings.clientSecret
  )
    throw new Error('Invalid managed identity configuration');
  const configuration = await oidc.discovery(issuer, settings.clientId, settings.clientSecret, undefined, {
    timeout: 8,
  });
  const meta = configuration.serverMetadata();
  if (
    meta.issuer !== settings.issuer ||
    [meta.authorization_endpoint, meta.token_endpoint, meta.jwks_uri].some((endpoint) => {
      if (typeof endpoint !== 'string') return true;
      const url = new URL(endpoint);
      return (
        url.protocol !== 'https:' ||
        localIssuer(url.hostname) ||
        !!url.username ||
        !!url.password ||
        !!url.hash
      );
    })
  )
    throw new Error('Unapproved identity endpoints');
  const provider = new ManagedParentOidc(configuration, settings.requiredAcr, settings.requiredAmr);
  discoveredProviders.add(provider);
  return provider;
}
