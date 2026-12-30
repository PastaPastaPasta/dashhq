import { posix } from 'node:path';

export const SITE = 'https://dashhq.org';

const decode = (text) => text.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');

export function attributes(tag) {
  const out = {};
  for (const [, name, double, single, bare] of tag.matchAll(/\s([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g)) out[name.toLowerCase()] = decode(double ?? single ?? bare);
  return out;
}

/** The origin of each site in the family, from the vendored shell's PRODUCTS table. */
export function productOrigins(shell) {
  const origins = Object.fromEntries([...shell.matchAll(/^\s*(\w+):\s*\{ name: '[^']*',\s*url: '([^']+)'/gm)].map(([, key, url]) => [key, url]));
  if (!origins.home || !origins.gov) throw new Error('could not read the PRODUCTS table in dashhq/dashhq-shell.js');
  return origins;
}

/** What `dashhq.href` makes of a link: scripts replace the authored href with this one. */
function familyUrl(origins, key, path, network) {
  if (!origins[key]) throw new Error(`unknown family site "${key}"`);
  const url = new URL(path || '/', origins[key]);
  if (network) url.searchParams.set('network', network);
  return url.href;
}

function htmlLinks(text, origins) {
  const links = [];
  for (const [tag] of text.replace(/<!--[\s\S]*?-->/g, '').matchAll(/<[a-z][^>]*>/gi)) {
    const a = attributes(tag);
    if (/^<link\b/i.test(tag) && /preconnect|dns-prefetch/.test(a.rel ?? '')) continue;
    links.push(a.href, a.src, a.source);
    if (/^https?:/.test(a.content ?? '')) links.push(a.content);
    if (a['data-family']) links.push(familyUrl(origins, a['data-family'], a['data-path'], a['data-network']));
  }
  return links;
}

function scriptLinks(text, origins) {
  const links = [...text.matchAll(/(['"`])(https?:\/\/[^'"`\s]+)\1/g)].map((match) => match[2]);
  for (const [, key, path, dynamic] of text.matchAll(/destination\('[^']*',\s*'(\w+)',\s*'([^']*)'(\s*\+)?/g)) {
    // A path completed at run time ('/mn/'+raw) has no fixed address; one completed in its query ('/search?q='+raw) does.
    if (!dynamic) links.push(familyUrl(origins, key, path));
    else if (path.includes('?')) links.push(familyUrl(origins, key, path.split('?')[0]));
  }
  links.push(...[...text.matchAll(/\bhref:\s*(['"])(\/[^'"]*)\1/g)].map((match) => match[2]));
  for (const [, key, path] of text.matchAll(/product:\s*'(\w+)',\s*path:\s*'([^']*)'/g)) links.push(familyUrl(origins, key, path));
  return links;
}

const cssLinks = (text) => [...text.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/url\(\s*(['"]?)([^'")]+)\1\s*\)/g)].map((match) => match[2]);
const markdownLinks = (text) => [...text.matchAll(/https?:\/\/[^\s<>()`'"|]+/g)].map(([url]) => url.replace(/[.,;:]+$/, ''));

export function extract(path, text, origins) {
  const links = path.endsWith('.html') ? htmlLinks(text, origins)
    : path.endsWith('.js') ? scriptLinks(text, origins)
    : path.endsWith('.css') ? cssLinks(text)
    : path.endsWith('.md') ? markdownLinks(text)
    : [];
  return [...new Set(links.filter((link) => link && !/^(?:data|mailto|blob):/.test(link)))];
}

const NOT_LINKS = /^https?:\/\/(?:www\.w3\.org\/(?:\d{4}|XML)\/|localhost\b|[\w.-]+\.localhost\b)/;

/**
 * Splits every link in `files` (path -> text) into external URLs (url -> the files that use it) and
 * problems with links to this site. Those are checked against the tree, since a pull request's own
 * pages are not live yet. `exists` says whether a path is a file here.
 */
export function collect(files, exists) {
  const origins = productOrigins(files.get('dashhq/dashhq-shell.js') ?? '');
  const external = new Map();
  const problems = [];
  for (const [path, text] of files) {
    for (const link of extract(path, text, origins)) {
      if (NOT_LINKS.test(link)) continue;
      let url;
      let problem;
      try {
        url = new URL(link, `${SITE}/${path}`);
        if (url.origin === SITE) problem = localProblem(url, files, exists);
      } catch {
        problems.push({ url: link, files: [path], problem: 'not a valid URL' });
        continue;
      }
      if (url.origin === SITE) {
        if (problem) problems.push({ url: link, files: [path], problem });
        continue;
      }
      url.hash = '';
      if (!external.has(url.href)) external.set(url.href, []);
      if (!external.get(url.href).includes(path)) external.get(url.href).push(path);
    }
  }
  return { external, problems };
}

function localProblem(url, files, exists) {
  const path = decodeURIComponent(url.pathname).slice(1);
  const file = path === '' || path.endsWith('/') ? posix.join(path, 'index.html') : path;
  if (!exists(file)) return exists(posix.join(file, 'index.html')) ? 'redirects: add the trailing slash' : `no such file: ${file}`;
  const id = decodeURIComponent(url.hash.slice(1));
  if (id && /\.(?:html|svg)$/.test(file)) {
    const ids = new Set([...(files.get(file) ?? '').matchAll(/\sid=(?:"([^"]*)"|'([^']*)')/g)].map((match) => match[1] ?? match[2]));
    if (!ids.has(id)) return `no element with id "${id}" in ${file}`;
  }
  return null;
}

export const allowedFor = (allow, url) => allow.find((entry) => entry.url === url || entry.url === url.split('?')[0]);

export function checkAllowList(allow, urls) {
  const problems = [];
  for (const { url, status, reason } of allow) {
    if (!(status >= 100) || !reason?.trim()) problems.push({ url, files: ['scripts/link-check/allow.json'], problem: 'an allow-list entry needs an HTTP status and a reason' });
    if (!urls.some((candidate) => allowedFor([{ url }], candidate))) problems.push({ url, files: ['scripts/link-check/allow.json'], problem: 'nothing links here any more: remove the entry' });
  }
  return problems;
}

const PERMANENT = new Set([301, 308]);
const wait = (ms) => new Promise((done) => setTimeout(done, ms));

async function follow(start, { fetch, timeout }) {
  const signal = AbortSignal.timeout(timeout);
  let url = start;
  let moved = null;
  let settled = false;
  for (let hop = 0; hop < 10; hop++) {
    const response = await fetch(url, { redirect: 'manual', signal, headers: { 'user-agent': 'Mozilla/5.0 (compatible; link-check)', accept: 'text/html,*/*;q=0.8' } });
    await response.body?.cancel();
    const location = response.headers.get('location');
    if (response.status < 300 || response.status > 399 || !location) return { status: response.status, moved, retryAfter: Number(response.headers.get('retry-after')) || 0 };
    url = new URL(location, url).href;
    if (!PERMANENT.has(response.status)) settled = true;
    if (!settled) moved = url;
  }
  return { status: 0, error: 'too many redirects', moved };
}

/** Failures that may pass: no answer, rate limits and server errors. */
export const transient = ({ status }) => status === 0 || status === 429 || status >= 500;

/**
 * Checks one URL. A permanent redirect (301, 308) is a problem: the link should name the new address.
 * A temporary one (302, 303, 307) is not, as with a repository's /releases/latest, but where it leads must work.
 */
export async function checkUrl(url, { fetch = globalThis.fetch, attempts = 2, timeout = 15_000, pause = 2_000 } = {}) {
  let result;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      result = await follow(url, { fetch, timeout });
    } catch (error) {
      result = { status: 0, error: error.name === 'TimeoutError' ? `no answer in ${timeout / 1000} s` : (error.cause?.code ?? error.cause?.message ?? error.message) };
    }
    if (!transient(result)) break;
    if (attempt < attempts) await wait(Math.max(pause * attempt, Math.min(result.retryAfter ?? 0, 10) * 1000));
  }
  return result;
}

export function judge(result, allowed) {
  const answer = result.error ?? `HTTP ${result.status}`;
  if (allowed && result.status === allowed.status) return { ok: true, allowed: true };
  if (result.error || result.status < 200 || result.status > 299) return { ok: false, problem: allowed ? `${answer}, but the allow-list expects ${allowed.status}` : answer };
  if (result.moved) return { ok: false, problem: `moved permanently to ${result.moved}` };
  return { ok: true, stale: Boolean(allowed) };
}

/** Runs `work` over `items`, at most `limit` at once and `perHost` at once for any one host. */
export async function pool(items, hostOf, work, { limit = 24, perHost = 2 } = {}) {
  const queue = [...items];
  const busy = new Map();
  const running = new Set();
  while (queue.length || running.size) {
    const next = running.size < limit ? queue.findIndex((item) => (busy.get(hostOf(item)) ?? 0) < perHost) : -1;
    if (next < 0) {
      await Promise.race(running);
      continue;
    }
    const [item] = queue.splice(next, 1);
    const host = hostOf(item);
    busy.set(host, (busy.get(host) ?? 0) + 1);
    const task = work(item).finally(() => {
      busy.set(host, busy.get(host) - 1);
      running.delete(task);
    });
    running.add(task);
  }
}

const code = (text) => `\`${String(text).replace(/[`\s|]+/g, ' ')}\``;

export function report({ checked, problems, allowed }) {
  const lines = [problems.length ? `${problems.length} of ${checked} links need a fix.` : `All ${checked} links work.`, ''];
  if (problems.length) lines.push('| Link | Problem | Used in |', '|---|---|---|', ...problems.map((p) => `| ${code(p.url)} | ${code(p.problem)} | ${p.files.map(code).join(', ')} |`), '');
  if (allowed.length) lines.push(`Allow-listed: ${allowed.map(code).join(', ')}`, '');
  return lines.join('\n');
}
