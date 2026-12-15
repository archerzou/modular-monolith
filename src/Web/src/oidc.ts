import { OidcClient, WebStorageStateStore } from 'oidc-client-ts';

function client(authority: string) {
  return new OidcClient({
    authority,
    client_id: import.meta.env.VITE_OIDC_CLIENT_ID || 'modular-monolith-web',
    redirect_uri: window.location.origin + '/',
    response_type: 'code',
    scope: import.meta.env.VITE_OIDC_SCOPE || 'openid profile email',
    resource: import.meta.env.VITE_OIDC_RESOURCE || undefined,
    disablePKCE: false,
    stateStore: new WebStorageStateStore({ store: window.sessionStorage })
  });
}

export async function beginSignIn(authority: string, navigate: (url: string) => void = url => window.location.assign(url)) {
  const request = await client(authority).createSigninRequest({});
  navigate(request.url);
}

export async function completeSignIn(authority: string, url: string) {
  const response = await client(authority).processSigninResponse(url);
  if (!response.access_token) throw new Error('The identity provider returned no access token.');
  return response.access_token;
}
