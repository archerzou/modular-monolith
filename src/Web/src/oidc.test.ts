import { webcrypto } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { beginSignIn, completeSignIn } from './oidc';

const authority = 'https://identity.example';
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); sessionStorage.clear(); });

it('uses the discovered authorization endpoint and a fresh S256 challenge for each sign-in', async () => {
  vi.stubGlobal('crypto', webcrypto);
  vi.stubEnv('VITE_OIDC_CLIENT_ID', 'registered-client');
  vi.stubEnv('VITE_OIDC_RESOURCE', 'https://api.example');
  vi.stubEnv('VITE_OIDC_SCOPE', 'openid profile orders');
  const discovery = vi.fn().mockImplementation(async () => Response.json({
    issuer: authority, authorization_endpoint: authority + '/hosted-login'
  }));
  vi.stubGlobal('fetch', discovery);
  const navigate = vi.fn<(url: string) => void>();
  await beginSignIn(authority, navigate);
  await beginSignIn(authority, navigate);
  const urls = navigate.mock.calls.map(([url]) => new URL(url));
  expect(urls[0].pathname).toBe('/hosted-login');
  expect(urls[0].searchParams.get('client_id')).toBe('registered-client');
  expect(urls[0].searchParams.get('code_challenge_method')).toBe('S256');
  expect(urls[0].searchParams.get('response_type')).toBe('code');
  expect(urls[0].searchParams.get('state')).toBeTruthy();
  expect(urls[0].searchParams.get('code_challenge')).not.toEqual(urls[1].searchParams.get('code_challenge'));
  expect(urls[0].searchParams.has('code_verifier')).toBe(false);
});

it('rejects a callback without a matching sign-in transaction', async () => {
  await expect(completeSignIn(authority, location.origin + '/?code=test&state=unknown')).rejects.toThrow();
});
