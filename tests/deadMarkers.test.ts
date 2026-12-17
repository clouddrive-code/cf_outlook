import assert from 'node:assert/strict';
import { doRefreshToken, isDeadRefreshTokenError, TOKEN_ENDPOINTS } from '../functions/api/graph.ts';

const deadCases = [
  'AADSTS50173: The provided grant has expired due to password change.',
  'AADSTS700082: The refresh token has expired due to inactivity.',
  'AADSTS700084: The refresh token has been revoked.',
];

const nonDeadCases = [
  'AADSTS9002332: Application is configured for organizational accounts only.',
  'invalid_grant: The grant is invalid.',
  'invalid_client: Client authentication failed.',
  'AADSTS700016: Application with identifier was not found.',
  'interaction_required: MFA or terms acceptance required.',
  'ETIMEDOUT: Connection timed out',
  'HTTP 503 Service Unavailable',
];

for (const error of deadCases) assert.equal(isDeadRefreshTokenError(error), true, error);
for (const error of nonDeadCases) assert.equal(isDeadRefreshTokenError(error), false, error);

const originalFetch = globalThis.fetch;
try {
  let requests: Array<{ url: string; clientId: string; scope: string }> = [];
  globalThis.fetch = async (input, init) => {
    const form = new URLSearchParams(String(init?.body));
    requests.push({ url: String(input), clientId: form.get('client_id') || '', scope: form.get('scope') || '' });
    return new Response(JSON.stringify({ access_token: 'consumer-access-token', expires_in: 3600 }), { status: 200 });
  };
  const personalAccount = await doRefreshToken('consumer-refresh-token', 'personal-app-client-id');
  assert.equal(personalAccount.success, true);
  assert.equal(requests.length, 1);
  assert.match(requests[0].url, /\/consumers\//);
  assert.equal(requests[0].clientId, 'personal-app-client-id');

  requests = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    const form = new URLSearchParams(String(init?.body));
    requests.push({ url, clientId: form.get('client_id') || '', scope: form.get('scope') || '' });
    return new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'invalid_grant' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  const exhausted = await doRefreshToken('refresh-token', 'personal-app-client-id', TOKEN_ENDPOINTS.length);
  assert.equal(exhausted.success, false);
  assert.equal(exhausted.is_dead, false);
  assert.equal(exhausted.requires_reauth, true);
  assert.equal(exhausted.attemptsUsed, TOKEN_ENDPOINTS.length);
  assert.deepEqual(requests.map(request => request.url), TOKEN_ENDPOINTS.map(endpoint => endpoint.url));
  assert.ok(requests.every(request => request.clientId === 'personal-app-client-id'));
  assert.match(exhausted.error || '', /reauthorize the mailbox/i);

  requests = [];
  const budgeted = await doRefreshToken('refresh-token', 'personal-app-client-id', 4);
  assert.equal(budgeted.attemptsUsed, 4);
  assert.deepEqual(requests.map(request => request.url), TOKEN_ENDPOINTS.slice(0, 4).map(endpoint => endpoint.url));
  assert.ok(requests.every(request => request.clientId === 'personal-app-client-id'));

  requests = [];
  const scopedFallback = await doRefreshToken('refresh-token', 'personal-app-client-id', 5);
  assert.equal(scopedFallback.attemptsUsed, 5);
  assert.ok(requests.some(request => request.scope.includes('https://graph.microsoft.com/Mail.Read ')));
  assert.ok(requests.every(request => request.clientId === 'personal-app-client-id'));

  requests = [];
  globalThis.fetch = async (input, init) => {
    const form = new URLSearchParams(String(init?.body));
    requests.push({ url: String(input), clientId: form.get('client_id') || '', scope: form.get('scope') || '' });
    if (requests.length === 1) {
      return new Response(JSON.stringify({
        error: 'invalid_request',
        error_description: 'AADSTS9002332: Application is configured for organizational accounts only.',
      }), { status: 400 });
    }
    return new Response(JSON.stringify({ access_token: 'org-access-token', expires_in: 3600 }), { status: 200 });
  };
  const orgAccount = await doRefreshToken('org-refresh-token', 'org-app-client-id');
  assert.equal(orgAccount.success, true);
  assert.equal(orgAccount.client_id, 'org-app-client-id');
  assert.equal(requests[0].url, TOKEN_ENDPOINTS[0].url);
  assert.match(requests[0].url, /\/consumers\//);
  assert.equal(requests[1].url, TOKEN_ENDPOINTS[1].url);
  assert.match(requests[1].url, /\/organizations\//);
  assert.ok(requests.every(request => request.clientId === 'org-app-client-id'));

  globalThis.fetch = async () => new Response(JSON.stringify({
    error: 'invalid_request',
    error_description: 'AADSTS9002332: Application is not configured for consumers.',
  }), { status: 400 });
  const unsupportedConsumerApp = await doRefreshToken('refresh-token', 'organization-only-app');
  assert.equal(unsupportedConsumerApp.is_dead, false);
  assert.equal(unsupportedConsumerApp.requires_reauth, false);
  assert.equal(unsupportedConsumerApp.configuration_error, true);
  assert.match(unsupportedConsumerApp.error || '', /AADSTS9002332/);

  globalThis.fetch = async () => new Response(JSON.stringify({
    error: 'invalid_client',
    error_description: 'Client authentication failed.',
  }), { status: 401 });
  const invalidClient = await doRefreshToken('refresh-token', 'invalid-app-id');
  assert.equal(invalidClient.is_dead, false);
  assert.equal(invalidClient.attemptsUsed, 1);

  requests = [];
  globalThis.fetch = async () => new Response(JSON.stringify({
    error: 'invalid_grant',
    error_description: 'AADSTS700082: Refresh token expired.',
  }), { status: 400 });
  const expired = await doRefreshToken('expired-token', 'personal-app-client-id');
  assert.equal(expired.is_dead, true);
  assert.equal(expired.requires_reauth, true);
  assert.equal(expired.attemptsUsed, 1);

  requests = [];
  const missingClientId = await doRefreshToken('refresh-token');
  assert.equal(missingClientId.success, false);
  assert.equal(missingClientId.attemptsUsed, 0);
} finally {
  globalThis.fetch = originalFetch;
}

console.log('✔ OAuth refresh endpoint fallback and token error classification passed.');
