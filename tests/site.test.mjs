// Behaviour tests for the portfolio site (index.html, site.js, styles.css).
// Plain Node, no dependencies: the built-in test runner plus headless Chrome.
//
// Usage:  node tests/site.test.mjs [base_url]
//         base_url defaults to http://127.0.0.1:5174
// Set CHROME_PATH to use another Chrome binary.
// The process exits non-zero when any test fails.
//
// Each test gets its own browser context, so storage, history and viewport never carry
// over from one test to the next. This file starts Chrome and stops it by its own
// process handle only. It never touches other Chrome windows.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const BASE = (process.argv[2] || 'http://127.0.0.1:5174').replace(/\/+$/, '');
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const KEY_CODES = { Escape: 27, ArrowLeft: 37, ArrowRight: 39 };
// Files that are not pages. They must return bytes, never the HTML of a fallback page.
// The exact MIME type is not checked: the local server does not map every extension.
const ASSET_FILE = /\.(css|js|webp|jpg|svg)$/;
// Current panel state, read in one expression.
const PANEL = `({
  open: document.getElementById('sheet').open,
  hash: location.hash,
  path: location.pathname,
  name: document.getElementById('s-name').textContent,
  count: document.getElementById('s-count').textContent
})`;
const CLOSED = { open: false, hash: '', path: '/' };
// Only the panel state and the address, for checks where the project text does not matter.
const ADDRESS = `({
  open: document.getElementById('sheet').open,
  hash: location.hash,
  path: location.pathname
})`;

// ---------- browser lifecycle ----------

let chrome = null;
let userDir = null;
let browser = null;
let browserUrl = null;

before(async () => {
  userDir = mkdtempSync(join(tmpdir(), 'pf-site-test-'));
  chrome = spawn(CHROME, [
    '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${userDir}`,
    '--no-first-run', '--hide-scrollbars', 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  const endpoint = await new Promise((resolve, reject) => {
    let log = '';
    chrome.once('error', reject);
    chrome.once('exit', (code) => reject(new Error(`Chrome exited before it reported a DevTools port (code ${code})`)));
    chrome.stderr.on('data', (chunk) => {
      log += chunk;
      const found = /DevTools listening on (ws:\/\/\S+)/.exec(log);
      if (found) resolve(found[1]);
    });
  });
  browserUrl = new URL(endpoint);
  browser = new Cdp(await openSocket(endpoint));
});

after(() => {
  if (browser) browser.close();
  if (chrome) chrome.kill();
  if (userDir) {
    try {
      rmSync(userDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch (err) {
      console.error(`could not delete the temporary Chrome profile ${userDir}: ${err.message}`);
    }
  }
});

function openSocket(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.addEventListener('open', () => resolve(ws), { once: true });
    ws.addEventListener('error', () => reject(new Error(`could not connect to ${url}`)), { once: true });
  });
}

function withTimeout(promise, ms, label) {
  let timer;
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out: ${label}`)), ms);
  });
  return Promise.race([promise, guard]).finally(() => clearTimeout(timer));
}

// Minimal Chrome DevTools Protocol client: request/response by id, events to a handler.
class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.onEvent = null;
    ws.addEventListener('message', (e) => {
      const msg = JSON.parse(e.data);
      if (msg.id !== undefined && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.message} (${msg.error.code})`));
        else resolve(msg.result);
      } else if (msg.method && this.onEvent) {
        this.onEvent(msg);
      }
    });
  }
  send(method, params = {}) {
    const id = this.nextId++;
    const reply = new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
    this.ws.send(JSON.stringify({ id, method, params }));
    return reply;
  }
  close() {
    this.ws.close();
  }
}

// One tab. Collects script errors from the moment it is opened.
class Page {
  constructor(cdp) {
    this.cdp = cdp;
    this.errors = [];
    this.loadWaiters = [];
    cdp.onEvent = (msg) => this.onEvent(msg);
  }

  onEvent(msg) {
    if (msg.method === 'Page.loadEventFired') {
      this.loadWaiters.splice(0).forEach((resolve) => resolve());
    } else if (msg.method === 'Runtime.exceptionThrown') {
      const d = msg.params.exceptionDetails;
      this.errors.push(d.exception?.description || d.text);
    } else if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error' && msg.params.entry.source !== 'network') {
      // Network failures (for example the Google Fonts request when offline) are not script errors.
      this.errors.push(msg.params.entry.text);
    } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
      this.errors.push(msg.params.args.map((a) => a.value ?? a.description ?? '').join(' '));
    }
  }

  async goto(path) {
    const loaded = new Promise((resolve) => this.loadWaiters.push(resolve));
    const nav = await this.cdp.send('Page.navigate', { url: BASE + path });
    if (nav.errorText) throw new Error(`navigation to ${path} failed: ${nav.errorText}`);
    await withTimeout(loaded, 10000, `load of ${path}`);
  }

  async ev(expression) {
    const res = await this.cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (res.exceptionDetails) {
      const d = res.exceptionDetails;
      throw new Error(`page threw: ${d.exception?.description || d.text}`);
    }
    return res.result.value;
  }

  // Runs trigger, then waits until the browser has fired hashchange (or 1 s has passed).
  // Waiting for the event, not for a fixed delay, keeps the check exact.
  async hashChangeAfter(trigger) {
    // The trailing "undefined" matters here too: see scrollSettled.
    await this.ev(`window.__hashSeen = new Promise((resolve) => {
      addEventListener('hashchange', () => resolve(true), { once: true });
      setTimeout(() => resolve(false), 1000);
    }); undefined`);
    await trigger();
    return this.ev('window.__hashSeen');
  }

  // Runs the action, then waits for the scroll event and two animation frames (the page's
  // scroll handler runs in one frame and updates the page in the next).
  async scrollSettled(action) {
    // The trailing "undefined" matters: ev() awaits a returned promise, and awaiting this one here
    // would wait for its 1 s timeout BEFORE the action runs. The promise would then be already done
    // when it is awaited below, so this helper would return before the scroll handler had run.
    await this.ev(`window.__scrollSeen = new Promise((resolve) => {
      const done = () => requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      addEventListener('scroll', done, { once: true });
      setTimeout(resolve, 1000);
    }); undefined`);
    await this.ev(action);
    await this.ev('window.__scrollSeen');
  }

  async key(name) {
    const base = { key: name, code: name, windowsVirtualKeyCode: KEY_CODES[name] };
    await this.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...base });
    await this.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
  }

  async swipe(x0, y0, x1, y1) {
    await this.cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: x0, y: y0 }] });
    await this.cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x1, y: y1 }] });
    await this.cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  }

  // A real mouse press and release, as a visitor makes them. Unlike element.click(), this sends
  // pointerdown first, and the click goes to the element under the release point.
  async mouseClick(x, y, releaseX = x, releaseY = y) {
    await this.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    await this.cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
    if (releaseX !== x || releaseY !== y) await this.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: releaseX, y: releaseY, buttons: 1 });
    await this.cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: releaseX, y: releaseY, button: 'left', buttons: 0, clickCount: 1 });
  }

  // Waits until every CSS transition running on the element has finished.
  async transitionsDone(selector) {
    await this.ev(`Promise.all(document.querySelector(${JSON.stringify(selector)}).getAnimations().map((a) => a.finished))`);
  }

  async setJavaScript(enabled) {
    await this.cdp.send('Emulation.setScriptExecutionDisabled', { value: !enabled });
  }
}

// Opens a new tab in its own browser context. Tests call this themselves so they never share state.
async function openPage(t, { width = 1440, height = 900, mobile = false, scheme = 'light', initScript = '' } = {}) {
  const { browserContextId } = await browser.send('Target.createBrowserContext');
  const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank', browserContextId });
  const cdp = new Cdp(await openSocket(`${browserUrl.protocol}//${browserUrl.host}/devtools/page/${targetId}`));
  t.after(async () => {
    cdp.close();
    await browser.send('Target.closeTarget', { targetId });
    await browser.send('Target.disposeBrowserContext', { browserContextId });
  });
  const page = new Page(cdp);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Log.enable');
  await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
  await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile });
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: mobile, maxTouchPoints: mobile ? 5 : 1 });
  if (initScript) await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: initScript });
  return page;
}

// Opens a project by tapping its row, the way a visitor does. Resolves once the address has changed.
async function openProject(page, slug) {
  await page.hashChangeAfter(() => page.ev(`document.querySelector('li[data-slug=${slug}] .row').click()`));
}

// Returns a description of every URL that does not answer 200 with real content.
// A missing file usually comes back as a 404 page, and a single-page fallback as 200 HTML.
async function brokenLocalUrls(urls) {
  const problems = [];
  for (const url of urls) {
    const res = await fetch(BASE + url);
    const body = await res.arrayBuffer();
    const type = res.headers.get('content-type') || '';
    const isHtml = /^text\/html/.test(type);
    if (res.status !== 200) problems.push(`${url} returned ${res.status}`);
    else if (ASSET_FILE.test(url) && (isHtml || body.byteLength === 0)) problems.push(`${url} is not a file (${type || 'untyped'}, ${body.byteLength} bytes)`);
    else if (!ASSET_FILE.test(url) && !isHtml) problems.push(`${url} is "${type || 'untyped'}", expected a page`);
  }
  return problems;
}

// Every test in this file uses this wrapper, so a hung page fails the test instead of the run.
function spec(name, fn) {
  test(name, { timeout: 30000 }, fn);
}

const PHONE = { width: 390, height: 844, mobile: true };

// ---------- page content ----------

spec('lists 18 projects, each with a unique slug and a known status', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  const s = await page.ev(`({
    rows: document.querySelectorAll('li[data-slug]').length,
    slugs: new Set([...document.querySelectorAll('li[data-slug]')].map((li) => li.dataset.slug)).size,
    statuses: [...new Set([...document.querySelectorAll('li[data-slug]')].map((li) => li.dataset.status))].sort()
  })`);
  assert.deepEqual(s, { rows: 18, slugs: 18, statuses: ['live', 'playable', 'prototype', 'waitlist'] });
});

spec('each group heading count matches the rows in that group', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  const groups = await page.ev(`[...document.querySelectorAll('.group')].map((g) => [
    g.dataset.cat, Number(g.querySelector('.section-h > span').textContent), g.querySelectorAll('li[data-slug]').length
  ])`);
  assert.deepEqual(groups, [['tools', 4, 4], ['ventures', 6, 6], ['sites', 4, 4], ['play', 4, 4]]);
});

spec('Ventures starts with HYDRGEL, then UNFILTERED', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  const order = await page.ev(`[...document.querySelectorAll('.group[data-cat=ventures] li[data-slug]')].map((li) => li.dataset.slug)`);
  assert.deepEqual(order, ['hydrgel', 'unfiltered', 'getforged', 'bikeme', 'droiding', 'divorcebuddy']);
});

spec('each filter chip count matches its category', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  const chips = await page.ev(`[...document.querySelectorAll('.chip')].map((c) => [c.dataset.cat, Number(c.querySelector('i').textContent)])`);
  assert.deepEqual(chips, [['all', 18], ['tools', 4], ['ventures', 6], ['sites', 4], ['play', 4]]);
});

// "Live now" counts projects a visitor can use today: live sites plus playable experiments.
spec('the "live now" stat equals the number of projects marked live or playable', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  const s = await page.ev(`({
    stat: Number(document.querySelector('.stats li:nth-child(2) b').textContent),
    marked: document.querySelectorAll('li[data-status="live"], li[data-status="playable"]').length
  })`);
  assert.equal(s.stat, s.marked);
});

const THINK = [
  ['Build first. Decide second.', 'A working prototype can answer more questions than weeks of discussion. Build something, put it in front of people and learn from what happens.'],
  ['Measure what matters.', 'Hours saved. Costs reduced. Revenue generated. For a commercial project, there should be a measurable reason for it to exist.'],
  ['Automate the work. Keep the judgement.', 'AI can research, analyse, draft and execute. People remain responsible for the decisions and their consequences.'],
  ['Give people their time back.', 'I’m particularly interested in eliminating the repetitive work that stops talented people doing what they’re actually good at.'],
  ['Own what gives you an advantage.', 'Businesses should consider owning the technology that makes them distinctive. AI has made bespoke software a realistic option for many more companies.']
];

spec('the title, the section headings and the five numbered points about AI are in place, word for word', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  const s = await page.ev(`({
    title: document.querySelector('h1').textContent,
    headings: [...document.querySelectorAll('h2.big')].map((h) => h.textContent),
    points: [...document.querySelectorAll('.ways li')].map((li) => [li.querySelector('h3').textContent, li.querySelector('p').textContent]),
    number: getComputedStyle(document.querySelector('.ways li'), '::before').content
  })`);
  assert.deepEqual(s, {
    title: 'Commercial instinct. Founder mentality. AI execution.',
    headings: ['About me', 'How I think about AI', 'Let’s build something.'],
    points: THINK,
    number: 'counter(way, decimal-leading-zero)'
  });
});

spec('every project row has its own colour behind the screenshot', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  const s = await page.ev(`(() => { const c = [...document.querySelectorAll('.row__img')].map((e) => getComputedStyle(e).backgroundColor); return { rows: c.length, different: new Set(c).size }; })()`);
  assert.deepEqual(s, { rows: 18, different: 18 });
});

spec('the intro and the About text are the approved wording', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  const s = await page.ev(`({ intro: [...document.querySelectorAll('.intro p')].map((p) => p.textContent), about: [...document.querySelectorAll('.about__text p')].map((p) => p.textContent) })`);
  assert.deepEqual(s, {
    intro: [
      'I’m Clifton Flack, an Entrepreneur, Manager and AI Enthusiast.',
      'Today, I combine my commercial experience with hands-on AI development to bring ideas to life, create new revenue opportunities and make businesses work smarter.'
    ],
    about: [
      'I’ve always been fascinated by how businesses are built, what makes them grow and how technology can change the way they operate. I’ve moved between founding my own companies and taking leadership roles in others.',
      'I founded CiiTECH and grew its flagship brand, Provacan, into one of the UK’s leading medical cannabis brands. Today I’m Chief Commercial Officer at SLA Pharma Group, working across international business development, commercial strategy and digital innovation.',
      'AI has changed how people work. I now build prototypes rather than presentations. Developing bespoke systems to test ideas, ship quicker and move faster.',
      'What motivates me is building something worthwhile, whether it’s my business or yours.',
      'Based in Israel and the UK, working internationally.'
    ]
  });
});

for (const [label, size] of [['phone', { width: 390, height: 844, mobile: true }], ['desktop', {}]]) {
  spec(`${label}: choosing a filter far down the list brings the first project of that group into view`, async (t) => {
    const page = await openPage(t, size);
    await page.goto('/');
    await page.scrollSettled(`document.querySelector('[data-slug=empirely]').scrollIntoView()`);
    await page.scrollSettled(`document.querySelector('.chip[data-cat=ventures]').click()`);
    const s = await page.ev(`(() => { const b = document.querySelector('[data-slug=hydrgel] .row').getBoundingClientRect(), bar = document.getElementById('filters').getBoundingClientRect();
      const covered = bar.left < b.right && bar.right > b.left && bar.bottom > b.top; return { top: b.top >= 0, whole: b.bottom <= innerHeight, covered }; })()`);
    assert.deepEqual(s, { top: true, whole: true, covered: false });
  });
}

spec('AI is written in capitals everywhere on the page and in its description', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  const words = await page.ev(`(document.body.textContent + document.querySelector('meta[name=description]').content).split(/[^A-Za-z]+/).filter((w) => w.toLowerCase() === 'ai')`);
  assert.ok(words.length > 5, 'the page must mention AI, or the check cannot fail');
  assert.deepEqual([...new Set(words)], ['AI']);
});

spec('every project has a description and a picture', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  const count = await page.ev(`[...document.querySelectorAll('li[data-slug]')].filter((li) =>
    li.querySelector('.row__desc').textContent.trim() !== '' && li.querySelector('img').getAttribute('src') !== null).length`);
  assert.equal(count, 18);
});

spec('every local link, stylesheet, script and picture resolves to a file of the right type', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  const urls = await page.ev(`[...new Set([
    ...[...document.querySelectorAll('a[href], link[href]')].map((e) => e.getAttribute('href')),
    ...[...document.querySelectorAll('img[src], script[src]')].map((e) => e.getAttribute('src'))
  ])].filter((u) => u.startsWith('/') && !u.startsWith('//'))`);
  assert.ok(urls.includes('/styles.css'), 'the list must include the stylesheet, or the check cannot fail');
  assert.deepEqual(await brokenLocalUrls(urls), []);
});

// Control for the check above: a missing file must be reported, or that check proves nothing.
spec('the local file check reports a missing picture (control)', async () => {
  const problems = await brokenLocalUrls(['/img/no-such-picture.webp']);
  assert.deepEqual(problems, ['/img/no-such-picture.webp returned 404']);
});

// ---------- without JavaScript ----------

spec('without JavaScript, all 18 projects are still listed', async (t) => {
  const page = await openPage(t);
  await page.setJavaScript(false);
  await page.goto('/');
  await page.setJavaScript(true);
  assert.equal(await page.ev(`document.querySelectorAll('.row').length`), 18);
});

spec('without JavaScript, the filter bar is hidden', async (t) => {
  const page = await openPage(t);
  await page.setJavaScript(false);
  await page.goto('/');
  await page.setJavaScript(true);
  assert.equal(await page.ev(`getComputedStyle(document.getElementById('filters')).display`), 'none');
});

spec('without JavaScript, every project with a web address links straight to it', async (t) => {
  const page = await openPage(t);
  await page.setJavaScript(false);
  await page.goto('/');
  await page.setJavaScript(true);
  const count = await page.ev(`[...document.querySelectorAll('a.row')].filter((a) => /^https:/.test(a.getAttribute('href'))).length`);
  assert.equal(count, 18);
});

spec('without JavaScript, every row links to a web address, a page or something on this page', async (t) => {
  const page = await openPage(t);
  await page.setJavaScript(false);
  await page.goto('/');
  await page.setJavaScript(true);
  // A #p- address opens a panel, and panels need JavaScript.
  const dead = await page.ev(`[...document.querySelectorAll('a.row')].map((a) => a.getAttribute('href') || '')
    .filter((h) => !(h.startsWith('https://') || h.startsWith('/') || (h.startsWith('#') && document.getElementById(h.slice(1)))))`);
  assert.deepEqual(dead, []);
});

spec('without JavaScript, the projects start at the left edge on desktop, with no empty filter column', async (t) => {
  const page = await openPage(t);
  await page.setJavaScript(false);
  await page.goto('/');
  await page.setJavaScript(true);
  const s = await page.ev(`({ intro: document.getElementById('hello').getBoundingClientRect().left, projects: document.getElementById('groups').getBoundingClientRect().left })`);
  assert.ok(Math.abs(s.projects - s.intro) <= 1, `the projects start at ${s.projects} px and the title at ${s.intro} px`);
});

// ---------- project panel ----------

spec('tapping a row opens its panel, adds the address and stays on the page', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await openProject(page, 'crm');
  assert.deepEqual(await page.ev(PANEL), { open: true, hash: '#p-crm', path: '/', name: 'CRM', count: '2 of 18 · Business tools' });
});

spec('the panel shows the status, type, address and description of the project', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await openProject(page, 'crm');
  const s = await page.ev(`({
    status: document.getElementById('s-status').textContent,
    statusKey: document.getElementById('s-status').dataset.s,
    type: document.getElementById('s-cat').textContent,
    address: document.getElementById('s-domain').textContent,
    descMatchesRow: document.getElementById('s-desc').textContent === document.querySelector('li[data-slug=crm] .row__desc').textContent
  })`);
  assert.deepEqual(s, { status: 'Live', statusKey: 'live', type: 'Business tools', address: 'crm.getbrian.xyz', descMatchesRow: true });
});

spec('the panel button links to the project site and names it', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await openProject(page, 'crm');
  const s = await page.ev(`({ href: document.getElementById('s-open').href, label: document.getElementById('s-open-label').textContent })`);
  assert.deepEqual(s, { href: 'https://crm.getbrian.xyz/', label: 'Open CRM' });
});

spec('the Resona panel links to the playable game', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await openProject(page, 'resona');
  const s = await page.ev(`({
    href: document.getElementById('s-open').getAttribute('href'),
    ariaDisabled: document.getElementById('s-open').getAttribute('aria-disabled'),
    label: document.getElementById('s-open-label').textContent,
    status: document.getElementById('s-status').textContent
  })`);
  assert.deepEqual(s, { href: 'https://resona-chi-five.vercel.app', ariaDisabled: null, label: 'Open Resona', status: 'Playable' });
});

// Every project has an address today, so this test takes one away before the site script reads the page.
const RESONA_WITHOUT_LINK = `new MutationObserver((_, watch) => {
  const row = document.querySelector('li[data-slug=resona] .row');
  if (row) { row.setAttribute('href', '#g-play'); watch.disconnect(); }
}).observe(document, { childList: true, subtree: true })`;

spec('the panel of a project with no address says Coming soon and has no link', async (t) => {
  const page = await openPage(t, { initScript: RESONA_WITHOUT_LINK });
  await page.goto('/');
  await openProject(page, 'resona');
  const s = await page.ev(`({
    ariaDisabled: document.getElementById('s-open').getAttribute('aria-disabled'),
    href: document.getElementById('s-open').getAttribute('href'),
    label: document.getElementById('s-open-label').textContent,
    address: document.getElementById('s-domain').textContent
  })`);
  assert.deepEqual(s, { ariaDisabled: 'true', href: null, label: 'Coming soon', address: 'Not public yet' });
});

spec('the first project shows "1 of 18" and disables Prev', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await openProject(page, 'contentflow');
  const s = await page.ev(`({
    count: document.getElementById('s-count').textContent,
    prev: document.getElementById('s-prev').disabled,
    next: document.getElementById('s-next').disabled
  })`);
  assert.deepEqual(s, { count: '1 of 18 · Business tools', prev: true, next: false });
});

spec('the last project shows "18 of 18" and disables Next', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await openProject(page, 'resona');
  const s = await page.ev(`({
    count: document.getElementById('s-count').textContent,
    prev: document.getElementById('s-prev').disabled,
    next: document.getElementById('s-next').disabled
  })`);
  assert.deepEqual(s, { count: '18 of 18 · Experiments', prev: false, next: true });
});

spec('Next crosses from one group into the next and updates the address', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await openProject(page, 'dealmaker');
  await page.ev(`document.getElementById('s-next').click()`);
  assert.deepEqual(await page.ev(PANEL), { open: true, hash: '#p-hydrgel', path: '/', name: 'HYDRGEL', count: '5 of 18 · Ventures' });
});

spec('Prev goes back one project and updates the address', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await openProject(page, 'diffdoc');
  await page.ev(`document.getElementById('s-prev').click()`);
  assert.deepEqual(await page.ev(PANEL), { open: true, hash: '#p-crm', path: '/', name: 'CRM', count: '2 of 18 · Business tools' });
});

spec('browser Back after Next closes the panel and returns to the page address', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await openProject(page, 'crm');
  await page.ev(`document.getElementById('s-next').click()`);
  await page.hashChangeAfter(() => page.ev('history.back()'));
  assert.deepEqual(await page.ev(ADDRESS), CLOSED);
});

spec('the Close button closes the panel and clears the address', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await openProject(page, 'merlows');
  await page.hashChangeAfter(() => page.ev(`document.getElementById('s-close').click()`));
  assert.deepEqual(await page.ev(ADDRESS), CLOSED);
});

spec('Close after Prev and Next leaves no project address behind', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await openProject(page, 'crm');
  await page.ev(`document.getElementById('s-prev').click()`);
  await page.ev(`document.getElementById('s-next').click()`);
  await page.ev(`document.getElementById('s-next').click()`);
  await page.hashChangeAfter(() => page.ev(`document.getElementById('s-close').click()`));
  assert.deepEqual(await page.ev(ADDRESS), CLOSED);
});

spec('Escape closes the panel and clears the address', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await openProject(page, 'bikeme');
  await page.hashChangeAfter(() => page.key('Escape'));
  assert.deepEqual(await page.ev(ADDRESS), CLOSED);
});

spec('Escape closes a panel opened from a deep link and leaves no address behind', async (t) => {
  const page = await openPage(t);
  await page.goto('/#p-unfiltered');
  await page.key('Escape');
  assert.deepEqual(await page.ev(ADDRESS), CLOSED);
});

spec('a click on the backdrop closes the panel', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await openProject(page, 'crm');
  // The panel is a drawer on the right of a 1440 px window, so x = 200 is on the dimmed backdrop.
  assert.equal(await page.ev(`document.elementFromPoint(200, 450) === document.getElementById('sheet')`), true, 'the press must start on the backdrop');
  await page.hashChangeAfter(() => page.mouseClick(200, 450));
  assert.deepEqual(await page.ev(ADDRESS), CLOSED);
});

// A text selection that starts in the panel and ends over the backdrop must not close it.
spec('a press inside the panel that is released on the backdrop does not close it', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await openProject(page, 'crm');
  const inside = await page.ev(`(() => { const b = document.getElementById('s-desc').getBoundingClientRect(); return [b.left + 10, b.top + b.height / 2]; })()`);
  await page.mouseClick(inside[0], inside[1], 200, 450);
  assert.deepEqual(await page.ev(PANEL), { open: true, hash: '#p-crm', path: '/', name: 'CRM', count: '2 of 18 · Business tools' });
});

spec('a click inside the panel does not close it', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await openProject(page, 'crm');
  await page.ev(`document.getElementById('s-desc').click()`);
  assert.deepEqual(await page.ev(PANEL), { open: true, hash: '#p-crm', path: '/', name: 'CRM', count: '2 of 18 · Business tools' });
});

// The row's href is pointed at a local file first, so if the page ever failed to stop the link,
// the browser would open a local file and not an external site.
spec('a plain click on a row is cancelled, so the link is not followed', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await page.ev(`document.querySelector('li[data-slug=crm] .row').setAttribute('href', '/robots.txt')`);
  await page.hashChangeAfter(() => page.ev(`window.__notCancelled = document.querySelector('li[data-slug=crm] .row').dispatchEvent(
    new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }))`));
  assert.equal(await page.ev('window.__notCancelled'), false);
});

spec('a Ctrl-click on a row is left to the browser', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await page.ev(`document.querySelector('li[data-slug=crm] .row').setAttribute('href', '/robots.txt')`);
  const s = await page.ev(`(() => {
    const notCancelled = document.querySelector('li[data-slug=crm] .row').dispatchEvent(
      new MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true, button: 0 }));
    return { notCancelled, open: document.getElementById('sheet').open, hash: location.hash };
  })()`);
  assert.deepEqual(s, { notCancelled: true, open: false, hash: '' });
});

// ---------- project addresses (#p-<slug>) ----------

spec('an address that names a project opens it on load', async (t) => {
  const page = await openPage(t);
  await page.goto('/#p-unfiltered');
  assert.deepEqual(await page.ev(PANEL), { open: true, hash: '#p-unfiltered', path: '/', name: 'UNFILTERED', count: '6 of 18 · Ventures' });
});

spec('an unknown project address opens no panel', async (t) => {
  const page = await openPage(t);
  await page.goto('/#p-nosuchthing');
  assert.deepEqual(await page.ev(ADDRESS), { open: false, hash: '#p-nosuchthing', path: '/' });
});

spec('an upper-case project address opens no panel', async (t) => {
  const page = await openPage(t);
  await page.goto('/#p-CRM');
  assert.equal(await page.ev('document.getElementById("sheet").open'), false);
});

spec('a project address with text after the slug opens no panel', async (t) => {
  const page = await openPage(t);
  await page.goto('/#p-crm/extra');
  assert.equal(await page.ev('document.getElementById("sheet").open'), false);
});

spec('a bare "#p-" address opens no panel', async (t) => {
  const page = await openPage(t);
  await page.goto('/#p-');
  assert.equal(await page.ev('document.getElementById("sheet").open'), false);
});

spec('changing to a second project address switches the panel', async (t) => {
  const page = await openPage(t);
  await page.goto('/#p-crm');
  await page.hashChangeAfter(() => page.ev(`location.hash = 'p-diffdoc'`));
  assert.deepEqual(await page.ev(PANEL), { open: true, hash: '#p-diffdoc', path: '/', name: 'DiffDoc', count: '3 of 18 · Business tools' });
});

spec('browser Back from the second project address shows the first project again', async (t) => {
  const page = await openPage(t);
  await page.goto('/#p-crm');
  await page.hashChangeAfter(() => page.ev(`location.hash = 'p-diffdoc'`));
  await page.hashChangeAfter(() => page.ev('history.back()'));
  assert.deepEqual(await page.ev(PANEL), { open: true, hash: '#p-crm', path: '/', name: 'CRM', count: '2 of 18 · Business tools' });
});

// ---------- filters ----------

spec('choosing Websites shows only that group and presses its chip', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await page.ev(`document.querySelector('.chip[data-cat=sites]').click()`);
  const s = await page.ev(`({
    visible: [...document.querySelectorAll('.group')].filter((g) => !g.hidden).map((g) => g.dataset.cat),
    pressed: [...document.querySelectorAll('.chip')].filter((c) => c.getAttribute('aria-pressed') === 'true').map((c) => c.dataset.cat)
  })`);
  assert.deepEqual(s, { visible: ['sites'], pressed: ['sites'] });
});

spec('the Websites filter lists six projects', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await page.ev(`document.querySelector('.chip[data-cat=sites]').click()`);
  assert.equal(await page.ev(`document.querySelectorAll('.group:not([hidden]) li[data-slug]').length`), 4);
});

spec('choosing All work after a filter shows every group again', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await page.ev(`document.querySelector('.chip[data-cat=sites]').click()`);
  await page.ev(`document.querySelector('.chip[data-cat=all]').click()`);
  const visible = await page.ev(`[...document.querySelectorAll('.group')].filter((g) => !g.hidden).map((g) => g.dataset.cat)`);
  assert.deepEqual(visible, ['tools', 'ventures', 'sites', 'play']);
});

spec('the group note shows only while a filter is on', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  const noteWithAll = await page.ev(`getComputedStyle(document.querySelector('.group[data-cat=sites] .group-note')).display`);
  await page.ev(`document.querySelector('.chip[data-cat=sites]').click()`);
  const noteWithFilter = await page.ev(`getComputedStyle(document.querySelector('.group[data-cat=sites] .group-note')).display`);
  assert.deepEqual({ noteWithAll, noteWithFilter }, { noteWithAll: 'none', noteWithFilter: 'block' });
});

spec('inside a filter, the first visible project disables Prev', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await page.ev(`document.querySelector('.chip[data-cat=sites]').click()`);
  await openProject(page, 'merlows');
  const s = await page.ev(`({
    count: document.getElementById('s-count').textContent,
    prev: document.getElementById('s-prev').disabled,
    next: document.getElementById('s-next').disabled
  })`);
  assert.deepEqual(s, { count: '1 of 4 · Websites', prev: true, next: false });
});

spec('inside a filter, the last visible project disables Next', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await page.ev(`document.querySelector('.chip[data-cat=sites]').click()`);
  await openProject(page, 'blitzspirit');
  const s = await page.ev(`({
    count: document.getElementById('s-count').textContent,
    prev: document.getElementById('s-prev').disabled,
    next: document.getElementById('s-next').disabled
  })`);
  assert.deepEqual(s, { count: '4 of 4 · Websites', prev: false, next: true });
});

spec('a deep link to a project the filter hides opens it, and Next walks the full list', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await page.ev(`document.querySelector('.chip[data-cat=sites]').click()`);
  await page.hashChangeAfter(() => page.ev(`location.hash = 'p-crm'`));
  assert.deepEqual(await page.ev(PANEL), { open: true, hash: '#p-crm', path: '/', name: 'CRM', count: '2 of 18 · Business tools' });
  await page.ev(`document.getElementById('s-next').click()`);
  assert.equal(await page.ev(`document.getElementById('s-name').textContent`), 'DiffDoc');
});

// ---------- list / grid view ----------

spec('the page opens as a grid, and the list view is remembered after reload', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  assert.equal(await page.ev(`document.querySelectorAll('.list.is-grid').length`), 4);
  await page.ev(`document.getElementById('v-list').click()`);
  await page.goto('/');
  assert.equal(await page.ev(`document.querySelectorAll('.list.is-grid').length`), 0);
});

spec('a stored view value that is neither list nor grid shows the grid', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await page.ev(`localStorage.setItem('pf-view', 'banana')`);
  await page.goto('/');
  const s = await page.ev(`({
    grids: document.querySelectorAll('.list.is-grid').length,
    gridPressed: document.getElementById('v-grid').getAttribute('aria-pressed')
  })`);
  assert.deepEqual(s, { grids: 4, gridPressed: 'true' });
});

spec('the view buttons show which layout is active', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  const PRESSED = `({ list: document.getElementById('v-list').getAttribute('aria-pressed'), grid: document.getElementById('v-grid').getAttribute('aria-pressed') })`;
  assert.deepEqual(await page.ev(PRESSED), { list: 'false', grid: 'true' });
  await page.ev(`document.getElementById('v-list').click()`);
  assert.deepEqual(await page.ev(PRESSED), { list: 'true', grid: 'false' });
});

// ---------- light and dark ----------

spec('with no saved choice and a dark system setting, the page is dark', async (t) => {
  const page = await openPage(t, { scheme: 'dark' });
  await page.goto('/');
  const s = await page.ev(`({ bg: getComputedStyle(document.body).backgroundColor, attr: document.documentElement.hasAttribute('data-theme') })`);
  assert.deepEqual(s, { bg: 'rgb(11, 14, 23)', attr: false });
});

spec('with no saved choice and a light system setting, the page is light', async (t) => {
  const page = await openPage(t, { scheme: 'light' });
  await page.goto('/');
  const s = await page.ev(`({ bg: getComputedStyle(document.body).backgroundColor, attr: document.documentElement.hasAttribute('data-theme') })`);
  assert.deepEqual(s, { bg: 'rgb(255, 255, 255)', attr: false });
});

spec('the theme button switches to the other theme and saves the choice', async (t) => {
  const page = await openPage(t, { scheme: 'light' });
  await page.goto('/');
  await page.ev(`document.getElementById('theme').click()`);
  const s = await page.ev(`({ bg: getComputedStyle(document.body).backgroundColor, saved: localStorage.getItem('pf-theme') })`);
  assert.deepEqual(s, { bg: 'rgb(11, 14, 23)', saved: 'dark' });
});

spec('a saved theme choice is applied on reload', async (t) => {
  const page = await openPage(t, { scheme: 'light' });
  await page.goto('/');
  await page.ev(`localStorage.setItem('pf-theme', 'dark')`);
  await page.goto('/');
  assert.equal(await page.ev(`getComputedStyle(document.body).backgroundColor`), 'rgb(11, 14, 23)');
});

spec('a saved light choice overrides a dark system setting', async (t) => {
  const page = await openPage(t, { scheme: 'dark' });
  await page.goto('/');
  await page.ev(`localStorage.setItem('pf-theme', 'light')`);
  await page.goto('/');
  assert.equal(await page.ev(`getComputedStyle(document.body).backgroundColor`), 'rgb(255, 255, 255)');
});

spec('a saved theme value that is neither dark nor light is ignored', async (t) => {
  const page = await openPage(t, { scheme: 'light' });
  await page.goto('/');
  await page.ev(`localStorage.setItem('pf-theme', 'blue')`);
  await page.goto('/');
  const s = await page.ev(`({ bg: getComputedStyle(document.body).backgroundColor, attr: document.documentElement.hasAttribute('data-theme') })`);
  assert.deepEqual(s, { bg: 'rgb(255, 255, 255)', attr: false });
});

// ---------- browser bar colour (theme-color meta tags, in document order: light, dark) ----------

const THEME_TAGS = `[...document.querySelectorAll('meta[name="theme-color"]')].map((m) => m.getAttribute('content'))`;

spec('theme bar: clicking the theme button sets both theme-color tags to the new theme colour', async (t) => {
  const page = await openPage(t, { scheme: 'light' });
  await page.goto('/');
  await page.ev(`document.getElementById('theme').click()`);
  assert.deepEqual(await page.ev(THEME_TAGS), ['#0B0E17', '#0B0E17']);
});

spec('theme bar: a second click sets both theme-color tags back to the light colour', async (t) => {
  const page = await openPage(t, { scheme: 'light' });
  await page.goto('/');
  await page.ev(`document.getElementById('theme').click()`);
  await page.ev(`document.getElementById('theme').click()`);
  assert.deepEqual(await page.ev(THEME_TAGS), ['#FFFFFF', '#FFFFFF']);
});

spec('theme bar: a saved dark choice sets both theme-color tags on load', async (t) => {
  const page = await openPage(t, { scheme: 'light' });
  await page.goto('/');
  await page.ev(`localStorage.setItem('pf-theme', 'dark')`);
  await page.goto('/');
  assert.deepEqual(await page.ev(THEME_TAGS), ['#0B0E17', '#0B0E17']);
});

// The dark tag starts as #0B0E17, so a saved light choice on a dark system changes it.
spec('theme bar: a saved light choice on a dark system sets both theme-color tags to light', async (t) => {
  const page = await openPage(t, { scheme: 'dark' });
  await page.goto('/');
  await page.ev(`localStorage.setItem('pf-theme', 'light')`);
  await page.goto('/');
  assert.deepEqual(await page.ev(THEME_TAGS), ['#FFFFFF', '#FFFFFF']);
});

spec('theme bar: with no saved choice on a light system, the tags keep their original colours', async (t) => {
  const page = await openPage(t, { scheme: 'light' });
  await page.goto('/');
  assert.deepEqual(await page.ev(THEME_TAGS), ['#FFFFFF', '#0B0E17']);
});

spec('theme bar: with no saved choice on a dark system, the tags keep their original colours', async (t) => {
  const page = await openPage(t, { scheme: 'dark' });
  await page.goto('/');
  assert.deepEqual(await page.ev(THEME_TAGS), ['#FFFFFF', '#0B0E17']);
});

// Private browsing can make localStorage throw on every access. The page must still work.
const BLOCK_STORAGE = `Object.defineProperty(window, 'localStorage', {
  configurable: true,
  get() { throw new DOMException('storage is blocked', 'SecurityError'); }
});`;
const STORAGE_STATE = `(() => { try { localStorage.getItem('x'); return 'available'; } catch (e) { return 'blocked'; } })()`;

spec('with localStorage blocked, the page loads with no script errors', async (t) => {
  const page = await openPage(t, { initScript: BLOCK_STORAGE });
  await page.goto('/');
  assert.equal(await page.ev(STORAGE_STATE), 'blocked', 'the test must really block storage');
  assert.deepEqual(page.errors, []);
});

spec('with localStorage blocked, the theme button still switches the theme', async (t) => {
  const page = await openPage(t, { initScript: BLOCK_STORAGE, scheme: 'light' });
  await page.goto('/');
  assert.equal(await page.ev(STORAGE_STATE), 'blocked', 'the test must really block storage');
  await page.ev(`document.getElementById('theme').click()`);
  assert.equal(await page.ev(`getComputedStyle(document.body).backgroundColor`), 'rgb(11, 14, 23)');
});

spec('with localStorage blocked, the list view still works', async (t) => {
  const page = await openPage(t, { initScript: BLOCK_STORAGE });
  await page.goto('/');
  assert.equal(await page.ev(STORAGE_STATE), 'blocked', 'the test must really block storage');
  await page.ev(`document.getElementById('v-list').click()`);
  assert.equal(await page.ev(`document.querySelectorAll('.list.is-grid').length`), 0);
});

// ---------- phone ----------

spec('phone: no sideways scroll', async (t) => {
  const page = await openPage(t, PHONE);
  await page.goto('/');
  // Not innerWidth: a phone zooms out to fit a wide page, which makes innerWidth grow with the overflow.
  assert.deepEqual(await page.ev(`({ page: document.documentElement.scrollWidth, screen: document.documentElement.clientWidth })`), { page: 390, screen: 390 });
});

// About shows Clifton's photo in place of the old career timeline. The photo is lazy, so scroll to it
// and wait for it, then check it really decoded (an empty or broken image has naturalWidth 0).
for (const [label, size] of [['phone', PHONE], ['desktop', {}]]) {
  spec(`${label}: About shows the photo, not the career timeline`, async (t) => {
    const page = await openPage(t, size);
    await page.goto('/');
    const s = await page.ev(`(async () => {
      const img = document.querySelector('#about .photo img');
      if (!img) return { photo: 'missing' };
      img.scrollIntoView({ block: 'center' });
      if (!img.complete || !img.naturalWidth) await new Promise((r) => { img.onload = img.onerror = r; setTimeout(r, 5000); });
      const about = document.getElementById('about').getBoundingClientRect(), b = img.getBoundingClientRect();
      return { photo: img.naturalWidth > 0 ? 'decoded' : 'broken', alt: img.alt.length > 10, inAbout: b.left >= about.left - 1 && b.right <= about.right + 1 && b.width > 200,
        timeline: !!document.querySelector('#about .path, #about [aria-label="Career"]') };
    })()`);
    assert.deepEqual(s, { photo: 'decoded', alt: true, inAbout: true, timeline: false });
  });
}

spec('phone: the first two projects are whole on the first screen, above the tab bar', async (t) => {
  const page = await openPage(t, PHONE);
  await page.goto('/');
  assert.deepEqual(await page.ev(`(() => { const fold = document.querySelector('.tabs').getBoundingClientRect().top; return [...document.querySelectorAll('.row')].slice(0, 2).map((r) => r.getBoundingClientRect().bottom <= fold); })()`), [true, true]);
});

// A panel taller than its screen used to squash its rows: the picture covered the title and the address vanished.
for (const [label, width, height] of [['small phone', 320, 568], ['phone', 390, 844], ['phone on its side', 844, 390], ['small phone on its side', 667, 375]]) {
  spec(`${label}: nothing in the project panel overlaps or is cut short`, async (t) => {
    const page = await openPage(t, { ...PHONE, width, height });
    await page.goto('/#p-gutxray'); // this project also has a note, so all five parts are present
    const s = await page.ev(`(() => {
      const parts = [...document.querySelectorAll('#s-body > *')].filter((e) => e.offsetParent), b = parts.map((e) => e.getBoundingClientRect()), overlaps = [];
      for (let i = 0; i < b.length; i++) for (let j = i + 1; j < b.length; j++)
        if (b[i].left < b[j].right - 1 && b[j].left < b[i].right - 1 && b[i].top < b[j].bottom - 1 && b[j].top < b[i].bottom - 1) overlaps.push(i + ' and ' + j);
      const facts = document.querySelector('.facts');
      return { parts: parts.length, overlaps, factsCut: facts.scrollHeight - facts.clientHeight > 1, sideways: document.getElementById('s-body').scrollWidth > document.getElementById('s-body').clientWidth }; })()`);
    assert.deepEqual(s, { parts: 5, overlaps: [], factsCut: false, sideways: false });
  });
}

for (const width of [320, 360, 390]) {
  spec(`the contact buttons are Book a call and LinkedIn, and stay inside the margins at ${width} px`, async (t) => {
    const page = await openPage(t, { ...PHONE, width, height: 700 });
    await page.goto('/');
    const s = await page.ev(`[...document.querySelectorAll('.links a')].map((a) => { const b = a.getBoundingClientRect(); return [a.firstChild.data.trim(), b.left >= 15 && b.right <= innerWidth - 15, a.scrollWidth <= a.clientWidth]; })`);
    assert.deepEqual(s, [['Book a call', true, true], ['LinkedIn', true, true]]);
  });
}

spec('Gastro X-Ray credits its anatomy models in the panel', async (t) => {
  const page = await openPage(t);
  await page.goto('/#p-gutxray');
  assert.deepEqual(await page.ev(`({ note: document.getElementById('s-note').textContent, shown: !!document.getElementById('s-note').offsetParent })`), { note: 'Anatomy models: BodyParts3D, CC BY 4.0.', shown: true });
});

spec('phone: every tap target is at least 40 px in both directions', async (t) => {
  const page = await openPage(t, PHONE);
  await page.goto('/');
  const small = await page.ev(`[...document.querySelectorAll('a, button')].filter((e) =>
    e.offsetParent && !e.closest('dialog') && !e.classList.contains('skip')).map((e) => {
      const b = e.getBoundingClientRect();
      return [(e.getAttribute('aria-label') || e.textContent).trim().slice(0, 30), Math.round(b.width), Math.round(b.height)];
    }).filter(([, w, h]) => w < 40 || h < 40)`);
  assert.deepEqual(small, []);
});

spec('phone: a grid view does not scroll sideways', async (t) => {
  const page = await openPage(t, PHONE);
  await page.goto('/');
  await page.ev(`document.getElementById('v-grid').click()`);
  assert.deepEqual(await page.ev(`({ page: document.documentElement.scrollWidth, screen: document.documentElement.clientWidth })`), { page: 390, screen: 390 });
});

spec('phone: a swipe left opens the next project', async (t) => {
  const page = await openPage(t, PHONE);
  await page.goto('/');
  await openProject(page, 'crm');
  assert.equal(await page.ev(`document.elementFromPoint(300, 500).closest('#s-body') !== null`), true, 'the swipe must start on the panel body');
  await page.swipe(300, 500, 100, 500);
  assert.equal(await page.ev(`document.getElementById('s-name').textContent`), 'DiffDoc');
});

spec('phone: a short swipe changes nothing', async (t) => {
  const page = await openPage(t, PHONE);
  await page.goto('/');
  await openProject(page, 'crm');
  await page.swipe(300, 500, 250, 500);
  assert.equal(await page.ev(`document.getElementById('s-name').textContent`), 'CRM');
});

spec('phone: a mostly vertical gesture changes nothing', async (t) => {
  const page = await openPage(t, PHONE);
  await page.goto('/');
  await openProject(page, 'crm');
  await page.swipe(200, 400, 120, 600);
  assert.equal(await page.ev(`document.getElementById('s-name').textContent`), 'CRM');
});

spec('phone: the filter bar is marked stuck only after the page scrolls past it', async (t) => {
  const page = await openPage(t, PHONE);
  await page.goto('/');
  const before = await page.ev(`document.getElementById('filters').classList.contains('stuck')`);
  await page.scrollSettled(`window.scrollTo(0, document.getElementById('groups').getBoundingClientRect().top + scrollY - 40)`);
  const after = await page.ev(`document.getElementById('filters').classList.contains('stuck')`);
  assert.deepEqual({ before, after }, { before: false, after: true });
});

// The class alone cannot prove the bar is on screen: a bar that scrolled away also has top <= 1.
spec('phone: the filter bar stays pinned at the top over the project list, and leaves at About', async (t) => {
  const page = await openPage(t, PHONE);
  await page.goto('/');
  const BAR = `(() => { const b = document.getElementById('filters'); const r = b.getBoundingClientRect(); const cs = getComputedStyle(b);
    const hit = document.elementFromPoint(innerWidth / 2, r.top + r.height / 2);
    return { top: Math.round(r.top), onTop: !!(hit && b.contains(hit)), shown: cs.visibility !== 'hidden' && Number(cs.opacity) > 0.5 }; })()`;
  await page.scrollSettled(`window.scrollTo(0, document.querySelector('.group[data-cat=sites]').getBoundingClientRect().top + scrollY - 20)`);
  const midList = await page.ev(BAR);
  assert.deepEqual(midList, { top: 0, onTop: true, shown: true }, 'bar should be pinned at the top in the middle of the list');
  await page.scrollSettled(`window.scrollTo(0, document.getElementById('about').getBoundingClientRect().top + scrollY + 40)`);
  // The bar fades out over 0.2 s. A read taken two frames after the scroll still sees it half visible.
  await page.transitionsDone('#filters');
  const atAbout = await page.ev(BAR);
  assert.equal(atAbout.shown && atAbout.onTop, false, 'bar should not cover the About section');
});

// The address is the last cell of the facts box. It must span the box and stay on one line.
spec('phone: the DivorceBuddy address cell spans the full width of the facts box', async (t) => {
  const page = await openPage(t, PHONE);
  await page.goto('/#p-divorcebuddy');
  const s = await page.ev(`(() => {
    const box = document.querySelector('.facts').getBoundingClientRect();
    const cell = document.getElementById('s-domain').parentElement.getBoundingClientRect();
    return { address: document.getElementById('s-domain').textContent, insetLeft: Math.round(cell.left - box.left), insetRight: Math.round(box.right - cell.right) };
  })()`);
  // The box has a 1 px border on each side, so a full-width cell sits 1 px in from each edge.
  assert.deepEqual(s, { address: 'daily-log-blond.vercel.app', insetLeft: 1, insetRight: 1 });
});

spec('phone: the DivorceBuddy address fits on one line', async (t) => {
  const page = await openPage(t, PHONE);
  await page.goto('/#p-divorcebuddy');
  const s = await page.ev(`(() => {
    const dd = document.getElementById('s-domain');
    const range = document.createRange();
    range.selectNodeContents(dd);
    return { address: dd.textContent, lines: new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size };
  })()`);
  assert.deepEqual(s, { address: 'daily-log-blond.vercel.app', lines: 1 });
});

spec('phone: Status and Type share the first row of the facts box, half each', async (t) => {
  const page = await openPage(t, PHONE);
  await page.goto('/#p-divorcebuddy');
  const s = await page.ev(`(() => {
    const box = document.querySelector('.facts').getBoundingClientRect();
    const [st, ty] = [...document.querySelectorAll('.facts > div')].map((d) => d.getBoundingClientRect());
    return { sameRow: Math.round(st.top) === Math.round(ty.top), halves: Math.abs(st.width - ty.width) <= 1 && st.width > box.width * 0.45 };
  })()`);
  assert.deepEqual(s, { sameRow: true, halves: true });
});

spec('phone: the CRM address cell spans the full width of the facts box', async (t) => {
  const page = await openPage(t, PHONE);
  await page.goto('/#p-crm');
  const s = await page.ev(`(() => {
    const box = document.querySelector('.facts').getBoundingClientRect();
    const cell = document.getElementById('s-domain').parentElement.getBoundingClientRect();
    return { address: document.getElementById('s-domain').textContent, insetLeft: Math.round(cell.left - box.left), insetRight: Math.round(box.right - cell.right) };
  })()`);
  assert.deepEqual(s, { address: 'crm.getbrian.xyz', insetLeft: 1, insetRight: 1 });
});

spec('phone: the CRM address fits on one line', async (t) => {
  const page = await openPage(t, PHONE);
  await page.goto('/#p-crm');
  const s = await page.ev(`(() => {
    const dd = document.getElementById('s-domain');
    const range = document.createRange();
    range.selectNodeContents(dd);
    return { address: dd.textContent, lines: new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size };
  })()`);
  assert.deepEqual(s, { address: 'crm.getbrian.xyz', lines: 1 });
});

// ---------- desktop ----------

// The intro is a band above the filters: inside the sticky filter column it pushed them off the screen.
spec('desktop: on a short laptop screen all filters are visible at the top and all through the list, beside the projects', async (t) => {
  const page = await openPage(t, { width: 1366, height: 700 });
  await page.goto('/');
  const BAR = `(() => { const b = document.getElementById('filters'), r = b.getBoundingClientRect(), g = document.getElementById('groups').getBoundingClientRect();
    return { whole: r.top >= 0 && r.bottom <= innerHeight, beside: r.right < g.left, shown: getComputedStyle(b).visibility === 'visible' && getComputedStyle(b).opacity === '1' }; })()`;
  assert.deepEqual(await page.ev(BAR), { whole: true, beside: true, shown: true }, 'top of the page');
  for (const id of ['g-tools', 'g-ventures', 'g-sites', 'g-play']) {
    await page.scrollSettled(`window.scrollTo(0, document.getElementById('${id}').getBoundingClientRect().top + scrollY - 80)`);
    await page.transitionsDone('#filters');
    assert.deepEqual(await page.ev(BAR), { whole: true, beside: true, shown: true }, id);
  }
  await page.scrollSettled(`window.scrollTo(0, document.getElementById('about').getBoundingClientRect().top + scrollY + 40)`);
  assert.equal(await page.ev(`document.getElementById('filters').getBoundingClientRect().bottom <= 0`), true, 'gone at About');
});

spec('desktop: the top half of the first two projects shows on a laptop first screen', async (t) => {
  const page = await openPage(t, { width: 1366, height: 700 });
  await page.goto('/');
  assert.deepEqual(await page.ev(`[...document.querySelectorAll('.row__img')].slice(0, 2).map((e) => { const b = e.getBoundingClientRect(); return b.top + b.height / 2 <= innerHeight; })`), [true, true]);
});

for (const width of [320, 360, 390, 600, 768, 959, 960, 1280, 1440, 1920]) {
  spec(`the title fits on its three lines at ${width} px, with no sideways scroll`, async (t) => {
    const page = await openPage(t, { width, height: 800 });
    await page.goto('/');
    await page.ev(`document.fonts.ready.then(() => 1)`);
    // Only the text itself: the spans are blocks, so their own boxes are always as wide as the title.
    const s = await page.ev(`(() => { const h = document.querySelector('h1'), box = h.getBoundingClientRect(), w = document.createTreeWalker(h, 4), rects = [];
      while (w.nextNode()) if (w.currentNode.data.trim()) { const r = document.createRange(); r.selectNodeContents(w.currentNode); rects.push(...[...r.getClientRects()].filter((b) => b.width > 1)); }
      return { lines: rects.length, fits: rects.every((b) => b.right <= box.right + 1), page: document.documentElement.scrollWidth, font: document.fonts.check('680 40px Archivo') }; })()`);
    assert.deepEqual(s, { lines: 3, fits: true, page: width, font: true });
  });
}

for (const view of ['list', 'grid']) {
  spec(`desktop: in ${view} view the projects fill the space beside the filters`, async (t) => {
    const page = await openPage(t);
    await page.goto('/');
    await page.ev(`document.getElementById('v-${view}').click()`);
    const s = await page.ev(`(() => { const r = (e) => e.getBoundingClientRect(), right = r(document.querySelector('.theme')).right; return { gap: Math.round(r(document.getElementById('groups')).left - r(document.getElementById('filters')).right), short: Math.round(right - r(document.querySelector('.list')).right) }; })()`);
    assert.deepEqual(s, { gap: 56, short: 0 });
  });
}

// A sticky column taller than the window never shows its lower end, so in a very short window it scrolls with the page.
spec('desktop: in a very short window every filter can be scrolled into view', async (t) => {
  const page = await openPage(t, { width: 1000, height: 260 });
  await page.goto('/');
  await page.scrollSettled(`window.scrollTo(0, document.getElementById('v-grid').getBoundingClientRect().bottom + scrollY - innerHeight + 10)`);
  const s = await page.ev(`(() => { const b = document.getElementById('v-grid').getBoundingClientRect(); return b.top >= 0 && b.bottom <= innerHeight; })()`);
  assert.equal(s, true);
});

spec('making the window narrow at About hides the filter bar without a scroll', async (t) => {
  const page = await openPage(t, { width: 1200, height: 800 });
  await page.goto('/');
  await page.scrollSettled(`document.getElementById('me-h').scrollIntoView()`);
  await page.cdp.send('Emulation.setDeviceMetricsOverride', { width: 700, height: 800, deviceScaleFactor: 1, mobile: false });
  // Put the state back to "not hidden", as it is on a desktop, then send only a resize.
  const s = await page.ev(`(async () => { const b = document.getElementById('filters'); await new Promise((r) => setTimeout(r, 300)); b.classList.remove('away');
    dispatchEvent(new Event('resize')); await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))); return b.classList.contains('away'); })()`);
  assert.equal(s, true);
});

spec('desktop: no sideways scroll', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  assert.equal(await page.ev(`document.documentElement.scrollWidth <= innerWidth`), true);
});

for (const [label, size] of [['phone', { width: 390, height: 844, mobile: true }], ['desktop', {}]]) {
  spec(`${label}: every group is an even grid, two projects to a row, all the same width`, async (t) => {
    const page = await openPage(t, size);
    await page.goto('/');
    const s = await page.ev(`(() => { const rows = {}, widths = new Set();
      for (const g of document.querySelectorAll('.group')) { const b = [...g.querySelectorAll('.row')].map((r) => r.getBoundingClientRect()); b.forEach((x) => widths.add(Math.round(x.width)));
        const tops = b.map((x) => Math.round(x.top)); rows[g.dataset.cat] = [...new Set(tops)].map((y) => tops.filter((v) => v === y).length); }
      return { rows, widths: widths.size }; })()`);
    assert.deepEqual(s, { rows: { tools: [2, 2], ventures: [2, 2, 2], sites: [2, 2], play: [2, 2] }, widths: 1 });
  });
}

spec('desktop: the ArrowRight key moves to the next project', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await openProject(page, 'bikeme');
  await page.key('ArrowRight');
  assert.equal(await page.ev(`document.getElementById('s-name').textContent`), 'Droiding');
});

spec('desktop: the ArrowLeft key moves to the previous project', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await openProject(page, 'diffdoc');
  await page.key('ArrowLeft');
  assert.equal(await page.ev(`document.getElementById('s-name').textContent`), 'CRM');
});

spec('desktop: the ArrowRight key on the last project stays on it', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await openProject(page, 'resona');
  await page.key('ArrowRight');
  assert.deepEqual(await page.ev(`({ name: document.getElementById('s-name').textContent, count: document.getElementById('s-count').textContent })`),
    { name: 'Resona', count: '18 of 18 · Experiments' });
});

spec('desktop: the arrow keys do nothing while the panel is closed', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await page.key('ArrowRight');
  assert.deepEqual(await page.ev(ADDRESS), CLOSED);
});

spec('desktop: Escape returns focus to the last project row shown', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await openProject(page, 'bikeme');
  await page.key('ArrowRight');
  await page.key('Escape');
  assert.equal(await page.ev(`document.activeElement.closest('li[data-slug]')?.dataset.slug ?? null`), 'droiding');
});

spec('desktop: the Work tab is current at the top of the page', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  assert.equal(await page.ev(`document.querySelector('.top__links [data-nav="work"]').getAttribute('aria-current')`), 'true');
});

spec('desktop: the About tab is current while About is in view', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await page.scrollSettled(`window.scrollTo(0, document.getElementById('about').getBoundingClientRect().top + scrollY)`);
  const s = await page.ev(`({
    about: document.querySelector('.top__links [data-nav="about"]').getAttribute('aria-current'),
    work: document.querySelector('.top__links [data-nav="work"]').getAttribute('aria-current')
  })`);
  assert.deepEqual(s, { about: 'true', work: 'false' });
});

spec('desktop: the Contact tab is current at the bottom of the page', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await page.scrollSettled(`window.scrollTo(0, document.documentElement.scrollHeight)`);
  assert.equal(await page.ev(`document.querySelector('.top__links [data-nav="contact"]').getAttribute('aria-current')`), 'true');
});

// The drawer slides in from the right, so the geometry is read only after its animation has finished.
// The old bar had 8 px of right padding and its focus ring looked cut at the edge. The ring reaches
// 4 px out, so 16 px leaves clear space round it; 8 px (the old value) must fail.
spec('desktop: the Close button sits at least 16 px inside the drawer right edge', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await openProject(page, 'crm');
  await page.transitionsDone('#sheet');
  const gap = await page.ev(`Math.round(document.getElementById('sheet').getBoundingClientRect().right - document.getElementById('s-close').getBoundingClientRect().right)`);
  assert.ok(gap >= 16, `the Close button is ${gap} px from the drawer right edge, less than 16 px`);
});

spec('desktop: the panel count starts at the same left edge as the title', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await openProject(page, 'crm');
  await page.transitionsDone('#sheet');
  const s = await page.ev(`({
    count: document.getElementById('s-count').getBoundingClientRect().left,
    name: document.getElementById('s-name').getBoundingClientRect().left
  })`);
  assert.ok(Math.abs(s.count - s.name) <= 1, `the count starts at ${s.count} px and the title at ${s.name} px`);
});

// ---------- load ----------

spec('the page loads with no script errors on a desktop', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  assert.deepEqual(page.errors, []);
});
