import { afterEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { clearSession, fetchProfile, fetchSchedule, requestDownload, requestJSON, requestResource, restoreSession, saveSession } from './api.js';

afterEach(() => mock.restoreAll());

test('uses the JSON API and preserves pagination and filter results', async () => {
  const page = { data: [{ id: 1, course_code: 'WAD301', course_name: 'Web', department: 'Computer Engineering', term: 5, date: '2026-11-02', start_time: '09:00:00', end_time: '10:00:00', rooms: [] }], total: 1, page: 2, page_size: 1 };
  mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, '/api/v1/schedule?page=2&q=Web');
    assert.equal(options.headers.Accept, 'application/json');
    return new Response(JSON.stringify(page));
  });
  assert.deepEqual(await fetchSchedule('page=2&q=Web'), page);
});

test('shows the safe server error instead of treating HTTP errors as empty schedules', async () => {
  mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ error: { message: 'Schedule data is temporarily unavailable.' } }), { status: 503 }));
  await assert.rejects(fetchSchedule(''), /temporarily unavailable/);
});

test('rejects HTML fallback and malformed pagination', async () => {
  mock.method(globalThis, 'fetch', async () => new Response('<html>SPA fallback</html>'));
  await assert.rejects(fetchSchedule(''), /unreadable response/);
  mock.restoreAll();
  mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ data: [], total: -1, page: 1, page_size: 20 })));
  await assert.rejects(fetchSchedule(''), /incomplete information/);
});

test('rejects incomplete exam data before rendering', async () => {
  mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ data: [{ id: 1, rooms: null }], total: 1, page: 1, page_size: 20 })));
  await assert.rejects(fetchSchedule(''), /incomplete information/);
});

test('profile uses a bearer token and the verified server identity', async () => {
  const profile = { id: 1, username: 'member.demo', role: 'member', permissions: [], personnel_id: null };
  mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, '/api/v1/me');
    assert.equal(options.headers.Authorization, 'Bearer test-token');
    assert.equal(options.cache, 'no-store');
    return new Response(JSON.stringify(profile));
  });
  assert.deepEqual(await fetchProfile('test-token'), profile);
});

test('profile preserves denied-session status and rejects malformed permissions', async () => {
  mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ error: { message: 'Account disabled.' } }), { status: 403 }));
  await assert.rejects(fetchProfile('test-token'), (error) => error.status === 403 && error.message === 'Account disabled.');
  mock.restoreAll();
  mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ id: 1, username: 'demo', role: 'administrator', permissions: ['invented'], personnel_id: null })));
  await assert.rejects(fetchProfile('test-token'), /incomplete/);
});

test('resource writes send authenticated JSON and support empty 204 responses', async () => {
  mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, '/api/v1/departments/7');
    assert.equal(options.headers.Authorization, 'Bearer transient-token');
    assert.equal(options.cache, 'no-store');
    if (options.method === 'PUT') {
      assert.equal(options.headers['Content-Type'], 'application/json');
      assert.deepEqual(JSON.parse(options.body), { name: 'Updated' });
      return new Response(JSON.stringify({ id: 7, name: 'Updated' }));
    }
    assert.equal(options.body, undefined);
    return new Response(null, { status: 204 });
  });
  assert.deepEqual(await requestResource('departments/7', 'transient-token', { method: 'PUT', body: { name: 'Updated' } }), { id: 7, name: 'Updated' });
  assert.equal(await requestResource('departments/7', 'transient-token', { method: 'DELETE' }), null);
});

test('resource validation errors retain field details and malformed lists fail visibly', async () => {
  mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ error: { message: 'Check fields.', fields: { name: 'Required.' } } }), { status: 400 }));
  await assert.rejects(requestResource('departments', 'token'), (error) => error.status === 400 && error.fields.name === 'Required.');
  mock.restoreAll();
  mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ data: [{ id: 1 }], page: 1, page_size: 0, total: 1 })));
  await assert.rejects(requestResource('departments', 'token'), /incomplete resource/);
});


test('workflow JSON preserves summaries without weakening resource validation', async () => {
  const value = { count: 0, ids: [] };
  mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, '/api/v1/schedule/automatic-planning');
    assert.equal(options.headers.Authorization, 'Bearer token');
    assert.equal(options.cache, 'no-store');
    assert.deepEqual(JSON.parse(options.body), { season: 'all' });
    return new Response(JSON.stringify(value));
  });
  const options = { method: 'POST', body: { season: 'all' } };
  assert.deepEqual(await requestJSON('schedule/automatic-planning', 'token', options), value);
  await assert.rejects(requestResource('schedule/automatic-planning', 'token', options), /incomplete resource/);
});

test('workflow transport preserves denied-session errors and rejects HTML and null JSON', async () => {
  mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ error: { message: 'Session ended.' } }), { status: 401 }));
  await assert.rejects(requestJSON('dashboard', 'token'), (error) => error.status === 401);
  mock.restoreAll();
  mock.method(globalThis, 'fetch', async () => new Response('<html>Fallback</html>'));
  await assert.rejects(requestJSON('dashboard', 'token'), /unreadable response/);
  mock.restoreAll();
  mock.method(globalThis, 'fetch', async () => new Response('null'));
  await assert.rejects(requestJSON('dashboard', 'token'), /incomplete information/);
});


test('downloads keep bearer credentials in the request header and reject HTML masquerading as files', async () => {
  mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, '/api/v1/backups');
    assert.equal(options.method, 'POST');
    assert.equal(options.headers.Accept, 'application/octet-stream');
    assert.equal(options.headers.Authorization, 'Bearer transient-token');
    assert.equal(options.cache, 'no-store');
    assert.equal(options.body, undefined);
    return new Response('PGDMPcomplete', { headers: { 'Content-Type': 'application/octet-stream' } });
  });
  assert.equal(await (await requestDownload('backups', 'transient-token', { method: 'POST' })).text(), 'PGDMPcomplete');
  mock.restoreAll();
  mock.method(globalThis, 'fetch', async () => new Response('<html>Fallback</html>', { headers: { 'Content-Type': 'text/html' } }));
  await assert.rejects(requestDownload('schedule/export', 'token'), /did not return the requested file/);
  mock.restoreAll();
  mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ error: { message: 'Administrator required.' } }), { status: 403 }));
  await assert.rejects(requestDownload('backups', 'token', { method: 'POST' }), (error) => error.status === 403);
});

test('session cookie client restores, saves, deduplicates, rotates, and clears sessions safely', async () => {
  const calls = [];
  mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push([url, options]);
    if (options.method === 'POST' || options.method === 'DELETE') return new Response(null, { status: 204 });
    return new Response(JSON.stringify({ token: 'access-1', refresh_token: 'refresh-1', id_token: 'id-1' }));
  });

  await clearSession();
  calls.length = 0;

  const restored = await restoreSession();
  assert.deepEqual(restored, { token: 'access-1', refresh_token: 'refresh-1', id_token: 'id-1' });
  assert.equal(calls[0][0], '/api/v1/auth/session');
  assert.equal(calls[0][1].credentials, 'same-origin');
  assert.equal(calls[0][1].cache, 'no-store');
  assert.equal(calls[0][1].headers.Accept, 'application/json');

  assert.equal(await saveSession({ authenticated: true, token: 'access-1', refreshToken: 'refresh-1', idToken: 'id-1' }), true);
  assert.equal(calls.length, 1);

  assert.equal(await saveSession({ authenticated: true, token: 'access-2', refreshToken: 'refresh-2', idToken: 'id-2' }), true);
  assert.equal(calls.length, 2);
  assert.equal(calls[1][1].method, 'POST');
  assert.equal(calls[1][1].headers.Authorization, 'Bearer access-2');
  assert.equal(calls[1][1].headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(calls[1][1].body), { refresh_token: 'refresh-2', id_token: 'id-2' });

  assert.equal(await saveSession({ authenticated: false, token: 'access-3', refreshToken: 'refresh-3' }), false);
  assert.equal(calls.length, 2);

  await clearSession();
  assert.equal(calls.length, 3);
  assert.equal(calls[2][1].method, 'DELETE');
  assert.equal(calls[2][1].credentials, 'same-origin');

  assert.equal(await saveSession({ authenticated: true, token: 'access-2', refreshToken: 'refresh-2' }), true);
  assert.equal(calls.length, 4);
  assert.deepEqual(JSON.parse(calls[3][1].body), { refresh_token: 'refresh-2' });
});

test('session cookie client handles empty, malformed, and unavailable responses without throwing', async () => {
  mock.method(globalThis, 'fetch', async () => new Response(null, { status: 204 }));
  assert.equal(await restoreSession(), null);
  mock.restoreAll();

  mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ token: 'only-access' })));
  assert.equal(await restoreSession(), null);
  mock.restoreAll();

  mock.method(globalThis, 'fetch', async () => { throw new Error('offline'); });
  assert.equal(await restoreSession(), null);
  assert.equal(await saveSession({ authenticated: true, token: 'offline-tok', refreshToken: 'offline-ref' }), false);
  await clearSession();
});

test('API URL validation blocks forged paths and strips unexpected query keys', async () => {
  await assert.rejects(requestJSON('../admin', 'token'), /Invalid API request path/);
  await assert.rejects(requestJSON('//evil.example/api', 'token'), /Invalid API request path/);
  await assert.rejects(requestResource('departments/abc', 'token'), /Invalid API request path/);
  await assert.rejects(requestResource('departments/7/decision', 'token'), /Invalid API request path/);
  const calls = [];
  mock.method(globalThis, 'fetch', async (url) => {
    calls.push(url);
    return new Response(JSON.stringify({ id: 7 }));
  });
  await requestResource('unavailability-requests/7/decision', 'token', { method: 'POST', body: { approved: true } });
  await requestJSON('reports/workload?page=2&unknown=drop&q=WAD%20301', 'token');
  assert.deepEqual(calls, [
    '/api/v1/unavailability-requests/7/decision',
    '/api/v1/reports/workload?page=2&q=WAD%20301',
  ]);
});
