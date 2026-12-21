import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve('..');
const executed = new Set();
const counts = [];

const EXAM_KEYS = [
  'id', 'course_id', 'course_code', 'course_name', 'term', 'department_id',
  'department', 'session_id', 'date', 'start_time', 'end_time', 'rooms',
].sort((a, b) => a.localeCompare(b));

const SET_ID_RE = /^pm\.collectionVariables\.set\('(\w+)', pm\.response\.json\(\)\.id\);$/;
const STATUS_RE = /^pm\.test\('HTTP (\d{3})', \(\) => pm\.response\.to\.have\.status\(\1\)\);$/;
const HEADER_INCLUDE_RE = /^pm\.test\('([^']+)', \(\) => pm\.expect\(pm\.response\.headers\.get\('([^']+)'\)\)\.to\.include\('([^']+)'\)\);$/;
const HEADER_EQL_RE = /^pm\.test\('([^']+)', \(\) => pm\.expect\(pm\.response\.headers\.get\('([^']+)'\)\)\.to\.eql\('([^']+)'\)\);$/;
const EMPTY_TEXT_RE = /^pm\.test\('([^']+)', \(\) => pm\.expect\(pm\.response\.text\(\)\)\.to\.eql\(''\)\);$/;

const PREREQUEST_HANDLERS = new Map([
  ["pm.collectionVariables.set('test_suffix', Date.now().toString(36));", ({ vars }) => {
    vars.set('test_suffix', Date.now().toString(36));
  }],
]);

const SETUP_HANDLERS = new Map([
  ['const page = pm.response.json();', ({ res }) => { res.json(); }],
  ["if (pm.response.json().data.length) pm.collectionVariables.set('audit_id', pm.response.json().data[0].id);", ({ res, vars }) => {
    const rows = res.json().data;
    if (rows.length) vars.set('audit_id', String(rows[0].id));
  }],
  ["pm.collectionVariables.set('test_allocation_id', pm.response.json().rooms[0].id);", ({ res, vars }) => {
    vars.set('test_allocation_id', String(res.json().rooms[0].id));
  }],
]);

function assertStrictPage({ res }) {
  const value = res.json();
  assert.ok(Array.isArray(value.data), 'Expected data array');
  assert.equal(value.page, 1);
  assert.equal(value.page_size, 20);
  assert.ok(value.total >= value.data.length, 'Expected total >= data.length');
}

function assertSchedulePage({ res }) {
  const page = res.json();
  assert.ok(Array.isArray(page.data), 'Expected data array');
  assert.ok(page.page > 0, 'Expected page > 0');
  assert.ok(page.page_size >= 1 && page.page_size <= 100, 'Expected page_size within 1..100');
  assert.ok(page.total >= 0, 'Expected total >= 0');
}

function assertJoinedExams({ res }) {
  for (const exam of res.json().data) {
    assert.deepEqual(Object.keys(exam).sort((a, b) => a.localeCompare(b)), EXAM_KEYS);
    assert.ok(Array.isArray(exam.rooms), 'Expected rooms array');
  }
}

function assertSessionCookieIssued({ res, vars }) {
  const header = res.headers.get('Set-Cookie') ?? '';
  const lower = header.toLowerCase();
  assert.ok(header.includes('exams_session='), 'Missing exams_session cookie');
  for (const token of ['httponly', 'secure', 'samesite=strict', 'path=/api/v1/auth/session']) {
    assert.ok(lower.includes(token), `Missing cookie attribute ${token}`);
  }
  const pair = header.split(';')[0];
  assert.ok(pair.length > 'exams_session='.length, 'Empty session cookie value');
  vars.set('session_cookie', pair);
}

function assertSessionCookieCleared({ res, vars }) {
  const header = res.headers.get('Set-Cookie') ?? '';
  const lower = header.toLowerCase();
  assert.ok(header.includes('exams_session=;'), 'Session cookie was not cleared');
  assert.ok(lower.includes('httponly'), 'Missing HttpOnly on cleared cookie');
  assert.ok(lower.includes('secure'), 'Missing Secure on cleared cookie');
  vars.delete('session_cookie');
}

const TEST_HANDLERS = new Map([
  ["pm.test('Batch result matches committed IDs', () => { const value = pm.response.json(); pm.expect(value.count).to.eql(value.ids.length); });", ({ res }) => {
    const value = res.json();
    assert.equal(value.count, value.ids.length);
  }],
  ["pm.test('Both services ready', () => { const body = pm.response.json(); pm.expect(body.checks.database).to.eql('ok'); pm.expect(body.checks.identity).to.eql('ok'); });", ({ res }) => {
    const body = res.json();
    assert.equal(body.checks.database, 'ok');
    assert.equal(body.checks.identity, 'ok');
  }],
  ["pm.test('Bounded dashboard previews', () => Object.values(pm.response.json().previews).forEach(rows => pm.expect(rows.length).to.be.at.most(5)));", ({ res }) => {
    for (const rows of Object.values(res.json().previews)) {
      assert.ok(rows.length <= 5, 'Preview exceeded 5 rows');
    }
  }],
  ["pm.test('Course filter applied', () => pm.response.json().data.forEach(exam => pm.expect((exam.course_code + ' ' + exam.course_name).toLowerCase()).to.include(pm.environment.get('q').toLowerCase())));", ({ res, env }) => {
    const query = (env.get('q') ?? '').toLowerCase();
    for (const exam of res.json().data) {
      assert.ok(`${exam.course_code} ${exam.course_name}`.toLowerCase().includes(query));
    }
  }],
  ["pm.test('Created resource location', () => pm.expect(pm.response.headers.get('Location')).to.include('/' + pm.response.json().id));", ({ res }) => {
    assert.ok((res.headers.get('Location') ?? '').includes(`/${res.json().id}`));
  }],
  ["pm.test('Filtered page metadata', () => { const body = pm.response.json(); pm.expect(body.data).to.be.an('array'); pm.expect(body.page).to.eql(1); pm.expect(body.page_size).to.eql(20); pm.expect(body.total).to.be.at.least(body.data.length); });", assertStrictPage],
  ["pm.test('HttpOnly Secure Strict session cookie is issued', () => { const header = pm.response.headers.get('Set-Cookie') || ''; const lower = header.toLowerCase(); pm.expect(header).to.include('exams_session='); pm.expect(lower).to.include('httponly'); pm.expect(lower).to.include('secure'); pm.expect(lower).to.include('samesite=strict'); pm.expect(lower).to.include('path=/api/v1/auth/session'); const pair = header.split(';')[0]; pm.expect(pair.length).to.be.above('exams_session='.length); pm.collectionVariables.set('session_cookie', pair); });", assertSessionCookieIssued],
  ["pm.test('Joined published exam data', () => page.data.forEach(exam => { pm.expect(exam).to.have.all.keys('id', 'course_id', 'course_code', 'course_name', 'term', 'department_id', 'department', 'session_id', 'date', 'start_time', 'end_time', 'rooms'); pm.expect(exam.rooms).to.be.an('array'); }));", assertJoinedExams],
  ["pm.test('Private attachment', () => { pm.expect(pm.response.headers.get('Cache-Control')).to.eql('no-store'); pm.expect(pm.response.headers.get('Content-Disposition')).to.include('attachment'); });", ({ res }) => {
    assert.equal(res.headers.get('Cache-Control'), 'no-store');
    assert.ok((res.headers.get('Content-Disposition') ?? '').includes('attachment'));
  }],
  ["pm.test('Process is live', () => pm.expect(pm.response.json().status).to.eql('ok'));", ({ res }) => {
    assert.equal(res.json().status, 'ok');
  }],
  ["pm.test('Public client configuration', () => { const config = pm.response.json(); pm.expect(config.client_id).to.eql('exam-web'); pm.expect(config.issuer).to.include('/realms/'); pm.expect(config).not.to.have.property('client_secret'); });", ({ res }) => {
    const config = res.json();
    assert.equal(config.client_id, 'exam-web');
    assert.ok(config.issuer.includes('/realms/'));
    assert.equal(Object.hasOwn(config, 'client_secret'), false);
  }],
  ["pm.test('Restored tokens match saved session', () => { const body = pm.response.json(); pm.expect(body.token).to.eql(pm.environment.get('access_token')); pm.expect(body.refresh_token).to.eql('postman-refresh-token-fixture'); pm.expect(body.id_token).to.eql('postman-id-token-fixture'); });", ({ res, env }) => {
    const body = res.json();
    assert.equal(body.token, env.get('access_token'));
    assert.equal(body.refresh_token, 'postman-refresh-token-fixture');
    assert.equal(body.id_token, 'postman-id-token-fixture');
  }],
  ["pm.test('Session cookie is cleared', () => { const header = pm.response.headers.get('Set-Cookie') || ''; const lower = header.toLowerCase(); pm.expect(header).to.include('exams_session=;'); pm.expect(lower).to.include('httponly'); pm.expect(lower).to.include('secure'); pm.collectionVariables.unset('session_cookie'); });", assertSessionCookieCleared],
  ["pm.test('Structured API error', () => pm.expect(pm.response.json().error.message).to.eql('API resource not found.'));", ({ res }) => {
    assert.equal(res.json().error.message, 'API resource not found.');
  }],
  ["pm.test('Structured validation error', () => pm.expect(pm.response.json().error).to.include.all.keys('code', 'message', 'request_id'));", ({ res }) => {
    const detail = res.json().error;
    for (const key of ['code', 'message', 'request_id']) {
      assert.ok(Object.hasOwn(detail, key), `Missing error key ${key}`);
    }
  }],
  ["pm.test('Valid page metadata', () => { const value = pm.response.json(); pm.expect(value.data).to.be.an('array'); pm.expect(value.page).to.eql(1); pm.expect(value.page_size).to.eql(20); pm.expect(value.total).to.be.at.least(value.data.length); });", assertStrictPage],
  ["pm.test('Valid page metadata', () => { pm.expect(page.data).to.be.an('array'); pm.expect(page.page).to.be.above(0); pm.expect(page.page_size).to.be.within(1, 100); pm.expect(page.total).to.be.at.least(0); });", assertSchedulePage],
  ["pm.test('Verified identity and permissions', () => { const profile = pm.response.json(); pm.expect(profile.id).to.be.above(0); pm.expect(profile.role).to.be.oneOf(['member', 'administrator']); pm.expect(profile.permissions).to.be.an('array'); });", ({ res }) => {
    const profile = res.json();
    assert.ok(profile.id > 0, 'Expected profile.id > 0');
    assert.ok(['member', 'administrator'].includes(profile.role), 'Unexpected role');
    assert.ok(Array.isArray(profile.permissions), 'Expected permissions array');
  }],
]);

function matchPatternLine(line) {
  let match = SET_ID_RE.exec(line);
  if (match) return { test: false, run: ({ res, vars }) => vars.set(match[1], String(res.json().id)) };
  match = STATUS_RE.exec(line);
  if (match) return { test: true, run: ({ res }) => assert.equal(res.status, Number.parseInt(match[1], 10)) };
  match = HEADER_INCLUDE_RE.exec(line);
  if (match) return { test: true, run: ({ res }) => assert.ok((res.headers.get(match[2]) ?? '').includes(match[3]), `${match[1]}: missing ${match[3]}`) };
  match = HEADER_EQL_RE.exec(line);
  if (match) return { test: true, run: ({ res }) => assert.equal(res.headers.get(match[2]), match[3], match[1]) };
  match = EMPTY_TEXT_RE.exec(line);
  if (match) return { test: true, run: ({ res }) => assert.equal(res.text(), '', match[1]) };
  return null;
}

export function resolveScriptHandler(listen, rawLine) {
  const line = rawLine.trim();
  if (!line) return { test: false, run: () => {} };
  if (listen === 'prerequest') {
    const handler = PREREQUEST_HANDLERS.get(line);
    return handler ? { test: false, run: handler } : null;
  }
  const setup = SETUP_HANDLERS.get(line);
  if (setup) return { test: false, run: setup };
  const exactTest = TEST_HANDLERS.get(line);
  if (exactTest) return { test: true, run: exactTest };
  return matchPatternLine(line);
}

function interpolate(value, env, vars) {
  return String(value).replaceAll(/\{\{([^}]+)\}\}/g, (token, name) => {
    if (env.has(name)) return env.get(name);
    if (vars.has(name)) return vars.get(name);
    return token;
  });
}

function authHeader(auth, env, vars) {
  if (!auth) return null;
  if (auth.type === 'bearer') {
    const entry = auth.bearer?.find((field) => field.key === 'token');
    return entry ? `Bearer ${interpolate(entry.value, env, vars)}` : null;
  }
  if (auth.type === 'oauth2') {
    const entry = auth.oauth2?.find((field) => field.key === 'accessToken');
    return entry ? `Bearer ${interpolate(entry.value, env, vars)}` : null;
  }
  return null;
}

function flattenItems(items, inheritedAuth = null, list = []) {
  for (const item of items) {
    const auth = item.auth ?? inheritedAuth;
    if (item.item) flattenItems(item.item, auth, list);
    else list.push({ item, auth: item.request.auth ?? auth });
  }
  return list;
}

function runEventLines(item, listen, ctx, stats) {
  for (const event of item.event ?? []) {
    if (event.listen !== listen) continue;
    for (const rawLine of event.script?.exec ?? []) {
      const handler = resolveScriptHandler(listen, rawLine);
      if (!handler) throw new Error(`Unsupported Postman ${listen} script: ${rawLine.trim()}`);
      if (handler.test) stats.assertions += 1;
      handler.run(ctx);
    }
  }
}

async function executeItem(entry, env, vars, allowedOrigin, stats, onRequest) {
  const { item, auth } = entry;
  runEventLines(item, 'prerequest', { env, vars }, stats);
  const req = item.request;
  const target = new URL(interpolate(req.url, env, vars));
  assert.equal(target.origin, allowedOrigin, `Blocked collection request outside ${allowedOrigin}`);
  const headers = new Headers();
  const authorization = authHeader(auth, env, vars);
  if (authorization) headers.set('Authorization', authorization);
  for (const header of req.header ?? []) {
    if (!header.disabled) headers.set(header.key, interpolate(header.value, env, vars));
  }
  const body = req.body?.mode === 'raw' && req.body.raw !== undefined ? interpolate(req.body.raw, env, vars) : undefined;
  const response = await fetch(target, { method: req.method, headers, body, signal: AbortSignal.timeout(60000) });
  stats.requests += 1;
  onRequest?.(req.method, target.pathname);
  const rawText = new TextDecoder().decode(new Uint8Array(await response.arrayBuffer()));
  let parsed;
  const res = {
    status: response.status,
    headers: response.headers,
    text: () => rawText,
    json: () => {
      parsed ??= JSON.parse(rawText);
      return parsed;
    },
  };
  runEventLines(item, 'test', { res, env, vars }, stats);
}

export async function runCollection({ collection, environment, allowedOrigin = 'http://localhost:8080', onRequest } = {}) {
  const env = new Map(environment.map(({ key, value }) => [key, String(value)]));
  const vars = new Map();
  const stats = { requests: 0, assertions: 0 };
  const failures = [];
  for (const entry of flattenItems(collection.item)) {
    try {
      await executeItem(entry, env, vars, allowedOrigin, stats, onRequest);
    } catch (error_) {
      failures.push({ name: entry.item.name, message: error_.message });
      break;
    }
  }
  return { stats, failures };
}

function contractOperations() {
  const operations = new Set();
  let path;
  for (const line of readFileSync(resolve(root, 'docs/openapi.yaml'), 'utf8').split('\n')) {
    const route = /^ {2}(\/[^:]+):$/.exec(line);
    if (route) path = route[1];
    const method = /^ {4}(get|post|put|delete):$/.exec(line);
    if (method && path) operations.add(`${method[1].toUpperCase()} ${path}`);
  }
  return operations;
}

export async function verifyCollection(request, token, administrator) {
  const collection = JSON.parse(readFileSync(resolve(root, 'docs/postman/exams.postman_collection.json'), 'utf8'));
  const variables = [
    { key: 'base_url', value: 'http://localhost:8080' },
    { key: 'issuer', value: 'http://localhost:8081/realms/exams' },
    { key: 'q', value: 'web' },
    { key: 'access_token', value: token, type: 'secret' },
  ];
  if (administrator) {
    const created = await request.post('/api/v1/unavailability-requests', { headers: { Authorization: `Bearer ${token}` }, data: { personnel_id: 1, date: '2026-11-06', session_id: null, type: 'leave', reason: 'Disposable Postman collection decision fixture' } });
    assert.equal(created.status(), 201);
    variables.push({ key: 'decision_request_id', value: String((await created.json()).id) });
    collection.item = collection.item.filter((item) => item.name !== 'Own reports (invigilator)');
  } else {
    collection.item = collection.item.filter((item) => item.name === 'Own reports (invigilator)');
  }
  const summary = await runCollection({
    collection,
    environment: variables,
    onRequest: (method, pathname) => {
      const path = pathname.replace(/^\/api\/v1/, '').replace(/\/[1-9]\d*(?=\/|$)/g, '/{id}');
      if (path !== '/missing') executed.add(`${method} ${path}`);
    },
  });
  assert.deepEqual(summary.failures, [], 'Postman collection assertions');
  counts.push({ role: administrator ? 'administrator' : 'invigilator', requests: summary.stats.requests, assertions: summary.stats.assertions });
  if (administrator) {
    const operations = [...executed].sort((a, b) => a.localeCompare(b));
    assert.deepEqual(operations, [...contractOperations()].sort((a, b) => a.localeCompare(b)));
    const directory = resolve(root, '.local/collection-evidence');
    mkdirSync(directory, { recursive: true });
    // Persist only counts and operation inventory, never tokens or request payloads.
    writeFileSync(resolve(directory, 'summary.json'), JSON.stringify({ counts, operations }, null, 2), { mode: 0o600 });
    console.log(`Postman collection proof: ${executed.size} API operations, ${counts.reduce((total, run) => total + run.assertions, 0)} passing assertions, tokens from real PKCE/MFA login.`);
  }
}
