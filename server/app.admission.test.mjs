import http from 'node:http';
import { it, expect } from 'vitest';
import { createApp } from './app.mjs';

// STE-943 F1: limit and slot state must be rechecked at admission, after the
// asynchronous body read, and reserved without an await in between. These tests
// stage the same uploads the audit used: one byte sent, body completed later.

const origin = 'https://quote.example.com';
const adminInput = { type: 'roofing', answers: { address: 'QA test address' }, pricing: { laborRate: 50, markup: 15, contingency: 10, tax: 6 }, area: 100 };
const publicBody = { address: '1 Test Street', roofWork: 'Replacement', roofArea: 100 };
const report = { summary: 'test estimate', items: [], assumptions: [], questions: [], marketRange: null };
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const waitFor = async (predicate, timeoutMs = 2000) => {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for admission');
    await delay(10);
  }
};

const adminFetcher = async url => {
  if (url.endsWith('/auth/login')) return new Response(JSON.stringify({ role: 'ADMIN', userId: 'qa-admin' }), { headers: { 'set-cookie': 'revive_session=upstream-private; Secure; HttpOnly' } });
  return Response.json({ role: 'ADMIN', userId: 'qa-admin' });
};

async function start(env = {}, options = {}) {
  const server = createApp({ env: { NODE_ENV: 'production', APP_ORIGIN: origin, OPENAI_API_KEY: 'test-only', ...env }, fetcher: adminFetcher, ...options });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

const post = (base, path, body, { cookie = '', forwarded } = {}) =>
  fetch(base + path, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}), ...(forwarded ? { 'X-Forwarded-For': forwarded } : {}) }, body: JSON.stringify(body) });

/** Open a request, send one byte, and return a promise for its response plus finish(). */
function stage(base, path, body, { cookie = '', forwarded } = {}) {
  const url = new URL(base + path);
  let req;
  const response = new Promise((resolve, reject) => {
    req = http.request({
      hostname: url.hostname, port: url.port, path: url.pathname, method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}), ...(forwarded ? { 'X-Forwarded-For': forwarded } : {}) },
    }, res => {
      let text = ''; res.setEncoding('utf8');
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body: text }));
    });
    req.on('error', reject);
    req.write(' ');
  });
  return { response, finish: () => req.end(JSON.stringify(body)) };
}

async function login(base) {
  const response = await post(base, '/api/portal/login', { email: 'qa@example.com', password: 'test-only' });
  return response.headers.get('set-cookie').split(';')[0];
}

it('admits only the first of four staged public uploads from one client', async () => {
  let generated = 0; let release;
  const gate = new Promise(resolve => { release = resolve; });
  const { server, base } = await start({}, { generate: async () => { generated += 1; await gate; return report; } });
  try {
    const staged = Array.from({ length: 4 }, () => stage(base, '/api/instant/estimate', publicBody, { forwarded: '203.0.113.30' }));
    staged[0].finish();
    await waitFor(() => generated === 1);
    expect(generated).toBe(1); // first upload admitted while the other three are still incomplete
    for (const s of staged.slice(1)) s.finish();
    // Rejected uploads answer without waiting for the generator. Release the
    // first request after a bounded race so a regression fails instead of hangs.
    try { await Promise.race([Promise.all(staged.slice(1).map(s => s.response)), delay(1500)]); }
    finally { release(); }
    const results = await Promise.all(staged.map(s => s.response));
    expect(results.map(r => r.status)).toEqual([200, 429, 429, 429]);
    expect(generated).toBe(1);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

it('admits only one of two staged admin uploads on the same session', async () => {
  let generated = 0; let release;
  const gate = new Promise(resolve => { release = resolve; });
  const { server, base } = await start({}, { generate: async () => { generated += 1; await gate; return report; } });
  try {
    const cookie = await login(base);
    const first = stage(base, '/api/ai/estimate', adminInput, { cookie });
    const second = stage(base, '/api/ai/estimate', adminInput, { cookie });
    first.finish();
    await waitFor(() => generated === 1);
    expect(generated).toBe(1);
    second.finish();
    try { await Promise.race([second.response, delay(1500)]); }
    finally { release(); }
    const results = await Promise.all([first.response, second.response]);
    expect(results.map(r => r.status)).toEqual([200, 429]);
    expect(generated).toBe(1);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

it('rejects the 13th staged admin upload under the 12/hour allowance', async () => {
  const { server, base } = await start({}, { generate: async () => report });
  try {
    const cookie = await login(base);
    const staged = Array.from({ length: 13 }, () => stage(base, '/api/ai/estimate', adminInput, { cookie }));
    const statuses = [];
    for (const request of staged) { request.finish(); statuses.push((await request.response).status); }
    expect(statuses.slice(0, 12)).toEqual(Array(12).fill(200));
    expect(statuses[12]).toBe(429);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

it('never blocks an admin estimate on the public global cap', async () => {
  const { server, base } = await start({ GLOBAL_HOURLY_GENERATION_CAP: '1' }, { generate: async () => report });
  try {
    expect((await post(base, '/api/instant/estimate', publicBody, { forwarded: '203.0.113.40' })).status).toBe(200);
    const cookie = await login(base);
    expect((await post(base, '/api/ai/estimate', adminInput, { cookie })).status).toBe(200);
  } finally { await new Promise(resolve => server.close(resolve)); }
});
