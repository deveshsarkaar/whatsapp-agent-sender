const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const SPEC_PATH = path.join(__dirname, '..', 'docs', 'openapi.json');

function readSpec() {
  return JSON.parse(fs.readFileSync(SPEC_PATH, 'utf8'));
}

// The spec must be valid JSON with the main endpoints an agent needs.
test('openapi: spec file is valid JSON and lists the main endpoints', () => {
  const spec = readSpec();
  assert.equal(typeof spec.openapi, 'string');
  assert.ok(spec.openapi.startsWith('3.0.'), `expected OpenAPI 3.0.x, got ${spec.openapi}`);
  assert.equal(typeof spec.info.title, 'string');
  const mustHave = [
    '/api/state', '/api/version', '/api/openapi.json',
    '/api/profiles', '/api/profiles/{id}', '/api/profiles/{id}/start',
    '/api/profiles/{id}/pairing-code', '/api/active-profile',
    '/api/groups', '/api/targets',
    '/api/send', '/api/variants', '/api/upload-numbers',
    '/api/upload-chat-ids', '/api/upload-media',
    '/api/communities', '/api/communities/members',
    '/api/runs', '/api/runs/{id}/delay', '/api/runs/{id}/pause',
    '/api/runs/{id}/resume', '/api/runs/{id}/stop',
    '/api/group-link/inspect', '/api/contact-series/preview',
    '/api/group-add-jobs', '/api/group-add-jobs/{id}',
    '/api/schedules', '/api/schedules/{id}',
    '/api/settings', '/api/proxies', '/api/proxies/{id}/test',
    '/api/templates', '/api/saved-lists', '/api/auto-replies',
    '/api/optouts', '/api/command', '/api/webhook/test',
    '/api/export/logs.csv', '/api/data/clear-logs'
  ];
  for (const p of mustHave) assert.ok(spec.paths[p], `spec is missing ${p}`);
  // Every $ref must resolve to a schema in the same document.
  const refs = new Set();
  JSON.stringify(spec, (key, value) => { if (key === '$ref') refs.add(value); return value; });
  for (const ref of refs) {
    const name = ref.split('/').pop();
    assert.ok(spec.components.schemas[name], `unresolved $ref ${ref}`);
  }
});

// The spec must match the server: no route missing, no invented endpoint.
test('openapi: every server route is in the spec and vice versa', () => {
  const spec = readSpec();
  const source = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const serverPaths = new Set();
  for (const match of source.matchAll(/app\.(get|post|delete)\('([^']+)'/g)) {
    serverPaths.add(match[2].replace(/:([A-Za-z]+)/g, '{$1}'));
  }
  assert.ok(serverPaths.size > 40, `expected many routes, found ${serverPaths.size}`);
  for (const p of serverPaths) assert.ok(spec.paths[p], `server route ${p} is missing from the spec`);
  for (const p of Object.keys(spec.paths)) {
    assert.ok(serverPaths.has(p) || p === '/api/openapi.json', `spec lists ${p}, which is not a server route`);
  }
});

// GET /api/openapi.json serves the spec file. Requiring server.js only
// builds the Express app — it listens only when run directly, and the
// WhatsAppManager constructor has no side effects.
test('openapi: GET /api/openapi.json returns the spec', async (t) => {
  const app = require('../server');
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;
  const response = await fetch(`http://127.0.0.1:${port}/api/openapi.json`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') || '', /json/);
  assert.deepEqual(await response.json(), readSpec());
});
