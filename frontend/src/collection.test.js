import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { resolveScriptHandler, runCollection } from '../tests/collection.js';

const collection = JSON.parse(readFileSync(new URL('../../docs/postman/exams.postman_collection.json', import.meta.url), 'utf8'));

test('collection runner supports every prerequest and test script in exams.postman_collection.json', () => {
  let requests = 0;
  let assertions = 0;
  function walk(items) {
    for (const item of items) {
      if (item.item) {
        walk(item.item);
        continue;
      }
      requests += 1;
      for (const event of item.event ?? []) {
        for (const line of event.script?.exec ?? []) {
          const handler = resolveScriptHandler(event.listen, line);
          assert.ok(handler, `Unsupported ${event.listen} line in "${item.name}": ${line}`);
          if (handler.test) assertions += 1;
        }
      }
    }
  }
  walk(collection.item);
  assert.equal(requests, 71);
  assert.equal(assertions, 195);
});

test('collection runner executes inherited auth, variables, cookies, assertions, and bail on failure', async () => {
  const seen = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, cookie: req.headers.cookie, body: Buffer.concat(chunks).toString('utf8') });
      if (req.url === '/api/v1/auth/session' && req.method === 'POST') {
        res.writeHead(204, { 'Cache-Control': 'no-store', 'Set-Cookie': 'exams_session=tok123; Path=/api/v1/auth/session; HttpOnly; Secure; SameSite=Strict' });
        res.end();
        return;
      }
      if (req.url === '/api/v1/auth/session' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ token: 'bearer-secret', refresh_token: 'postman-refresh-token-fixture', id_token: 'postman-id-token-fixture' }));
        return;
      }
      if (req.url === '/api/v1/departments' && req.method === 'POST') {
        res.writeHead(201, { 'Content-Type': 'application/json', Location: '/api/v1/departments/42' });
        res.end(JSON.stringify({ id: 42 }));
        return;
      }
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'boom' } }));
    });
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address();
  const origin = `http://127.0.0.1:${port}`;
  try {
    const mini = {
      item: [
        {
          name: 'Auth folder',
          auth: { type: 'bearer', bearer: [{ key: 'token', value: '{{access_token}}' }] },
          item: [
            {
              name: 'Save session',
              event: [{
                listen: 'test',
                script: {
                  exec: [
                    "pm.test('HTTP 204', () => pm.response.to.have.status(204));",
                    "pm.test('HttpOnly Secure Strict session cookie is issued', () => { const header = pm.response.headers.get('Set-Cookie') || ''; const lower = header.toLowerCase(); pm.expect(header).to.include('exams_session='); pm.expect(lower).to.include('httponly'); pm.expect(lower).to.include('secure'); pm.expect(lower).to.include('samesite=strict'); pm.expect(lower).to.include('path=/api/v1/auth/session'); const pair = header.split(';')[0]; pm.expect(pair.length).to.be.above('exams_session='.length); pm.collectionVariables.set('session_cookie', pair); });",
                  ],
                },
              }],
              request: { method: 'POST', url: '{{base_url}}/api/v1/auth/session', body: { mode: 'raw', raw: '{}' } },
            },
            {
              name: 'Create department',
              event: [
                { listen: 'prerequest', script: { exec: ["pm.collectionVariables.set('test_suffix', Date.now().toString(36));"] } },
                {
                  listen: 'test',
                  script: {
                    exec: [
                      "pm.test('HTTP 201', () => pm.response.to.have.status(201));",
                      "pm.collectionVariables.set('test_departments_id', pm.response.json().id);",
                      "pm.test('Created resource location', () => pm.expect(pm.response.headers.get('Location')).to.include('/' + pm.response.json().id));",
                    ],
                  },
                },
              ],
              request: { method: 'POST', url: '{{base_url}}/api/v1/departments', body: { mode: 'raw', raw: '{"name":"Dept {{test_suffix}}"}' } },
            },
          ],
        },
        {
          name: 'Restore session',
          event: [{
            listen: 'test',
            script: {
              exec: [
                "pm.test('HTTP 200', () => pm.response.to.have.status(200));",
                "pm.test('Restored tokens match saved session', () => { const body = pm.response.json(); pm.expect(body.token).to.eql(pm.environment.get('access_token')); pm.expect(body.refresh_token).to.eql('postman-refresh-token-fixture'); pm.expect(body.id_token).to.eql('postman-id-token-fixture'); });",
              ],
            },
          }],
          request: { method: 'GET', header: [{ key: 'Cookie', value: '{{session_cookie}}' }], url: '{{base_url}}/api/v1/auth/session' },
        },
        {
          name: 'Failing request',
          event: [{ listen: 'test', script: { exec: ["pm.test('HTTP 200', () => pm.response.to.have.status(200));"] } }],
          request: { method: 'GET', url: '{{base_url}}/api/v1/departments/{{test_departments_id}}' },
        },
        {
          name: 'Skipped after bail',
          request: { method: 'GET', url: '{{base_url}}/api/v1/should-not-run' },
        },
      ],
    };
    const result = await runCollection({
      collection: mini,
      environment: [{ key: 'base_url', value: origin }, { key: 'access_token', value: 'bearer-secret' }],
      allowedOrigin: origin,
    });
    assert.equal(result.stats.requests, 4);
    assert.equal(result.stats.assertions, 7);
    assert.equal(result.failures.length, 1);
    assert.equal(result.failures[0].name, 'Failing request');
    assert.equal(seen[0].auth, 'Bearer bearer-secret');
    assert.match(seen[1].body, /Dept [0-9a-z]+/);
    assert.equal(seen[2].cookie, 'exams_session=tok123');
    assert.equal(seen[3].url, '/api/v1/departments/42');
  } finally {
    await new Promise((done) => server.close(done));
  }
});
