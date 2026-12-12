import { createRemoteJWKSet, jwtVerify } from 'jose';
declare const __CONDUIT_BASE_PATH__: string;
export const conduitBasePath = typeof __CONDUIT_BASE_PATH__ === 'string' ? __CONDUIT_BASE_PATH__ : '';
const callbackURL = () => location.origin + conduitBasePath + '/callback';
const config = () => globalThis.PAID_CONFIG;
const random = () => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
export async function login() {
  const verifier = random(), state = random(), nonce = random();
  const challenge = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
  sessionStorage.setItem('oidc', JSON.stringify({ verifier, state, nonce }));
  const target = new URL(config().authorizationEndpoint ?? ((config().oidcOrigin ?? config().issuer) + '/authorize'));
  Object.entries({ client_id: config().oidcClientID ?? 'realworld', response_type: 'code', scope: 'openid profile', redirect_uri: callbackURL(), code_challenge: challenge, code_challenge_method: 'S256', state, nonce }).forEach(([k,v]) => target.searchParams.set(k,v));
  location.assign(target.href);
}
export class OidcStateMismatch extends Error {}

export async function callback() {
  const params = new URLSearchParams(location.search), pending = JSON.parse(sessionStorage.getItem('oidc') ?? 'null');
  if (!pending || pending.state !== params.get('state')) throw new OidcStateMismatch('This sign-in attempt has expired or was replaced.');
  sessionStorage.removeItem('oidc');
  const origin = config().oidcOrigin ?? config().issuer;
  const response = await fetch(config().tokenEndpoint ?? (origin + '/token'), { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'authorization_code', client_id: config().oidcClientID ?? 'realworld', redirect_uri: callbackURL(), code: params.get('code') ?? '', code_verifier: pending.verifier }) });
  if (!response.ok) throw new Error('OIDC token exchange failed');
  const tokens = await response.json();
  const { payload } = await jwtVerify(tokens.id_token, createRemoteJWKSet(new URL(config().jwksURI ?? (origin + '/jwks'))), { issuer: config().issuer, audience: config().oidcClientID ?? 'realworld' });
  if (payload.nonce !== pending.nonce) throw new Error('OIDC nonce mismatch');
  const session = await fetch(config().mutationOrigin + '/api/session', { method: 'POST', redirect: 'error', headers: { authorization: `Bearer ${tokens.access_token}`, 'content-type': 'application/json' }, body: '{}' });
  if (!session.ok) throw new Error('Account session failed');
  localStorage.setItem('token', JSON.stringify(tokens.access_token));
  location.replace(conduitBasePath + '/');
}
