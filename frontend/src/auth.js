import Keycloak from 'keycloak-js';
import { clearSession, restoreSession, saveSession } from './api.js';

let initialization;

function hasAuthCallback(location = window.location) {
  const hash = new URLSearchParams(location.hash.replace(/^#/, ''));
  const query = new URLSearchParams(location.search);
  return ['code', 'error', 'state'].some((key) => hash.has(key) || query.has(key));
}

// One adapter initialization survives React StrictMode; session persistence uses the API HttpOnly cookie.
export function authentication() {
  if (!initialization) initialization = initialize().catch((error) => {
    initialization = undefined;
    throw error;
  });
  return initialization;
}

async function initialize() {
  const response = await fetch('/api/v1/auth/config', { signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error('Sign-in is temporarily unavailable. You can still browse the published schedule.');
  const config = await response.json();
  if (typeof config.url !== 'string' || typeof config.realm !== 'string' || config.client_id !== 'exam-web') {
    throw new Error('Sign-in is temporarily unavailable. Please try again later.');
  }
  const client = new Keycloak({ url: config.url, realm: config.realm, clientId: config.client_id });
  // Keycloak schedules the initial expiry timer only when this callback already exists.
  client.onTokenExpired = () => {
    void client.updateToken(30).then((refreshed) => {
      if (refreshed) void saveSession(client);
    }).catch(() => {
      void clearSession();
      if (client.authenticated) client.clearToken();
    });
  };
  const baseOptions = { pkceMethod: 'S256', checkLoginIframe: false, responseMode: 'fragment', flow: 'standard', scope: 'openid' };
  const saved = hasAuthCallback() ? null : await restoreSession();
  if (saved) {
    try {
      await client.init({
        ...baseOptions,
        token: saved.token,
        refreshToken: saved.refresh_token,
        ...(saved.id_token ? { idToken: saved.id_token } : {}),
      });
    } catch {
      await clearSession();
      await client.init(baseOptions);
    }
    if (client.authenticated) {
      try {
        await client.updateToken(30);
      } catch {
        await clearSession();
        client.clearToken();
      }
    }
  } else {
    await client.init(baseOptions);
  }
  if (client.authenticated) await saveSession(client);
  return client;
}
