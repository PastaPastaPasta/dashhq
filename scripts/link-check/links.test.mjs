import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { allowedFor, checkAllowList, checkUrl, collect, extract, judge, pool, productOrigins, report } from './links.mjs';

const SHELL = `
    home:     { name: 'dashhq',     url: 'https://dashhq.org',     door: 'home' },
    gov:      { name: 'Governance', url: 'https://gov.dashhq.org', door: 'governance', net: true },
    radar:    { name: 'Radar',      url: 'https://radar.dashhq.org', door: 'network', net: true },`;
const origins = productOrigins(SHELL);
const site = (pages) => {
  const files = new Map([['dashhq/dashhq-shell.js', SHELL], ...Object.entries(pages)]);
  return collect(files, (path) => files.has(path));
};
const reply = (status, location) => new Response(null, { status, headers: location ? { location } : {} });
const serve = (routes) => async (url) => {
  const next = routes[url];
  if (next instanceof Error) throw next;
  return typeof next === 'function' ? next() : reply(...next);
};

test('reads authored and script-resolved links from a page', () => {
  const html = `<!-- <a href="https://gone.example/">x</a> --><meta content="https://a.example/og.png" property="og:image"/>
    <a data-family="gov" data-path="/masternodes" data-network="mainnet" href="https://b.example/?x=1&amp;y=2">x</a><img src='/i.png'>`;
  assert.deepEqual(extract('index.html', html, origins), ['https://a.example/og.png', 'https://b.example/?x=1&y=2', 'https://gov.dashhq.org/masternodes?network=mainnet', '/i.png']);
});

test('reads every way of writing an attribute', () => {
  assert.deepEqual(extract('a.html', `<a href = "/a/">a</a><a class=x href=/b/>b</a><a href='/c/'>c</a>`, origins), ['/a/', '/b/', '/c/']);
});

test('reads literal and family links from a script', () => {
  const js = `destination('A', 'radar', '/masternodes', 'x'); destination('B', 'radar', '/mn/'+raw, 'x'); destination('C', 'radar', '/find?q='+raw, 'x');
    ({title:'D', product:'gov', path:'/names', href:'https://d.example/'}, {href:'/identity/'})`;
  assert.deepEqual(extract('hub.js', js, origins), ['https://d.example/', 'https://radar.dashhq.org/masternodes', 'https://radar.dashhq.org/find', '/identity/', 'https://gov.dashhq.org/names']);
});

test('still understands how this repository writes its links', () => {
  const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
  const real = productOrigins(read('dashhq/dashhq-shell.js'));
  assert.ok(Object.keys(real).length >= 15);
  const hub = extract('hub.js', read('hub.js'), real);
  for (const url of ['https://gov.dashhq.org/names', 'https://radar.dashhq.org/masternodes', 'https://explorer.dashhq.org/search', 'https://multisig.dashhq.org/']) assert.ok(hub.includes(url), url);
  assert.ok(extract('directory/index.html', read('directory/index.html'), real).length > 80);
});

test('checks links to this site against the tree', () => {
  const { external, problems } = site({
    'index.html': '<a href="/directory/#one">a</a><a href="/directory/#two">b</a><a href="/directory">c</a><a href="https://dashhq.org/gone/">d</a><a href="#top">e</a><a href="https://x.example/#y">f</a><a href="/%ZZ">g</a>',
    'directory/index.html': '<li id="one"><a href="https://x.example/">x</a></li>',
    'hub.css': 'a{background:url("/missing.png")}',
  });
  assert.deepEqual([...external].filter(([url]) => url === 'https://x.example/'), [['https://x.example/', ['index.html', 'directory/index.html']]]);
  assert.deepEqual(problems.map((p) => [p.url, p.problem]), [
    ['/directory/#two', 'no element with id "two" in directory/index.html'],
    ['/directory', 'redirects: add the trailing slash'],
    ['https://dashhq.org/gone/', 'no such file: gone/index.html'],
    ['#top', 'no element with id "top" in index.html'],
    ['/%ZZ', 'not a valid URL'],
    ['/missing.png', 'no such file: missing.png'],
  ]);
});

test('a permanent redirect is a problem, a temporary one is not', async () => {
  const fetch = serve({
    'https://a.example/old': [301, '/new'], 'https://a.example/new': [200],
    'https://a.example/latest': [302, '/v1'], 'https://a.example/v1': [200],
    'https://a.example/moved/latest': [301, '/latest'], 'https://a.example/lost': [302, '/404'], 'https://a.example/404': [404],
  });
  const verdict = async (path) => judge(await checkUrl(`https://a.example${path}`, { fetch, pause: 0 }));
  assert.deepEqual(await verdict('/old'), { ok: false, problem: 'moved permanently to https://a.example/new' });
  assert.equal((await verdict('/latest')).ok, true);
  assert.deepEqual(await verdict('/moved/latest'), { ok: false, problem: 'moved permanently to https://a.example/latest' });
  assert.deepEqual(await verdict('/lost'), { ok: false, problem: 'HTTP 404' });
});

test('retries server and network errors, not a plain 404', async () => {
  let calls = 0;
  const flaky = serve({ 'https://a.example/': () => (++calls < 3 ? reply(502) : reply(200)) });
  assert.equal((await checkUrl('https://a.example/', { fetch: flaky, attempts: 3, pause: 0 })).status, 200);
  assert.equal(calls, 3);
  let misses = 0;
  await checkUrl('https://a.example/', { fetch: serve({ 'https://a.example/': () => (misses++, reply(404)) }), pause: 0 });
  assert.equal(misses, 1);
  const down = await checkUrl('https://a.example/', { fetch: serve({ 'https://a.example/': Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }) }), pause: 0 });
  assert.deepEqual(judge(down), { ok: false, problem: 'ENOTFOUND' });
});

test('an allow-list entry excuses one status and must stay in use', () => {
  const entry = { url: 'https://gov.dashhq.org/names', status: 404, reason: 'app route' };
  assert.equal(allowedFor([entry], 'https://gov.dashhq.org/names?network=mainnet'), entry);
  assert.equal(judge({ status: 404 }, entry).ok, true);
  assert.equal(judge({ status: 500 }, entry).ok, false);
  assert.equal(judge({ status: 200 }, entry).stale, true);
  assert.deepEqual(checkAllowList([entry], ['https://gov.dashhq.org/names']), []);
  assert.equal(checkAllowList([{ ...entry, reason: '' }], []).length, 2);
  assert.equal(checkAllowList([{ ...entry, status: 0 }], [entry.url]).length, 1);
});

test('limits requests to one host', async () => {
  let now = 0;
  let most = 0;
  await pool([1, 2, 3, 4, 5], () => 'host', async () => {
    most = Math.max(most, ++now);
    await new Promise((done) => setTimeout(done, 1));
    now--;
  }, { perHost: 2 });
  assert.equal(most, 2);
});

test('the report keeps remote text inside code spans', () => {
  const text = report({ checked: 1, allowed: [], problems: [{ url: 'https://a.example/', files: ['x'], problem: 'moved to `@someone` | y' }] });
  assert.match(text, /\| `moved to @someone y` \|/);
});
