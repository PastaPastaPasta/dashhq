#!/usr/bin/env node
// Checks every link on dashhq.org: pages, scripts, stylesheets and docs, from the tracked files.
//   node scripts/link-check/check.mjs [--report <file>]
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { allowedFor, checkAllowList, checkUrl, collect, judge, pool, report, transient } from './links.mjs';

const root = join(import.meta.dirname, '../..');
const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean);
const files = new Map(tracked.filter((path) => /\.(?:html|js|css|md|svg)$/.test(path)).map((path) => [path, readFileSync(join(root, path), 'utf8')]));
const allow = JSON.parse(readFileSync(join(import.meta.dirname, 'allow.json'), 'utf8'));

const { external, problems } = collect(files, (path) => tracked.includes(path));
problems.push(...checkAllowList(allow, [...external.keys()]));
const allowed = [];
const results = new Map();
const check = (urls, options) => pool(urls, (url) => new URL(url).host, async (url) => results.set(url, await checkUrl(url, options)));
await check([...external.keys()]);
const unsure = [...external.keys()].filter((url) => transient(results.get(url)));
if (unsure.length) {
  console.log(`Checking ${unsure.length} again in a minute: ${unsure.join(' ')}`);
  await wait(60_000);
  await check(unsure, { attempts: 1, timeout: 30_000 });
}
for (const [url, result] of results) {
  const entry = allowedFor(allow, url);
  const verdict = judge(result, entry);
  if (!verdict.ok) problems.push({ url, files: external.get(url), problem: verdict.problem });
  if (verdict.allowed) allowed.push(url);
  if (verdict.stale) console.log(`${process.env.GITHUB_ACTIONS ? '::warning::' : 'warning: '}${url} answers normally now; its allow-list entry can go`);
}

problems.sort((a, b) => a.url.localeCompare(b.url));
const text = report({ checked: external.size, problems, allowed: allowed.sort() });
console.log(text);
const [flag, out] = process.argv.slice(2);
if (flag === '--report') writeFileSync(out, text);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
process.exitCode = problems.length ? 1 : 0;
