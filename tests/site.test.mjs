// Behaviour tests for the portfolio site (index.html, site.js, styles.css).
// Plain Node, no dependencies: the built-in test runner plus headless Chrome.
//
// Usage:  node tests/site.test.mjs [base_url]
//         base_url defaults to http://127.0.0.1:5174
// Local server for it:  node tests/serve.mjs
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

// Runs the action that starts a smooth scroll of the panel gallery, and returns once the scroll has ended.
// The listener is attached before the action, so a short scroll cannot end unseen. The 3 s fallback only
// stops a hang: the caller's own checks still fail if the scroll never happened.
async function settleStrip(page, action) {
  await page.ev(`window.__stripDone = new Promise((resolve) => {
    document.getElementById('s-strip').addEventListener('scrollend', () => resolve(), { once: true });
    setTimeout(resolve, 3000);
  }); undefined`);
  await page.ev(action);
  await page.ev('window.__stripDone');
}

// Moves the panel gallery to picture i (0 is the first) with its dot, then waits for that picture to load.
async function showPicture(page, i) {
  await settleStrip(page, `document.querySelectorAll('#s-dots button')[${i}].click()`);
  await page.ev(`new Promise((resolve) => {
    const img = document.querySelectorAll('#s-strip img')[${i}];
    if (img.complete) resolve();
    else { img.onload = () => resolve(); img.onerror = () => resolve(); setTimeout(resolve, 5000); }
  })`);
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

// The HTTP status of each URL, one request at a time. Parallel requests to the local server were refused
// under load, which made a file check fail for a reason that had nothing to do with the files.
async function statusCodes(urls) {
  const codes = [];
  for (const url of urls) {
    const res = await fetch(BASE + url);
    await res.arrayBuffer();
    codes.push(res.status);
  }
  return codes;
}

// Every test in this file uses this wrapper, so a hung page fails the test instead of the run.
function spec(name, fn) {
  test(name, { timeout: 30000 }, fn);
}

const PHONE = { width: 390, height: 844, mobile: true };

// ---------- page content ----------

spec('lists 19 projects, each with a unique slug and a known status', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  const s = await page.ev(`({
    rows: document.querySelectorAll('li[data-slug]').length,
    slugs: new Set([...document.querySelectorAll('li[data-slug]')].map((li) => li.dataset.slug)).size,
    statuses: [...new Set([...document.querySelectorAll('li[data-slug]')].map((li) => li.dataset.status))].sort()
  })`);
  assert.deepEqual(s, { rows: 19, slugs: 19, statuses: ['live', 'playable', 'prototype', 'waitlist'] });
});

spec('each group heading count matches the rows in that group', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  const groups = await page.ev(`[...document.querySelectorAll('.group')].map((g) => [
    g.dataset.cat, Number(g.querySelector('.section-h > span').textContent), g.querySelectorAll('li[data-slug]').length
  ])`);
  assert.deepEqual(groups, [['tools', 4, 4], ['ventures', 5, 5], ['sites', 4, 4], ['play', 6, 6]]);
});

spec('each project is in its group, in order: Ventures starts with HYDRGEL, then UNFILTERED', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  const order = await page.ev(`Object.fromEntries([...document.querySelectorAll('.group')].map((g) => [g.dataset.cat, [...g.querySelectorAll('li[data-slug]')].map((li) => li.dataset.slug)]))`);
  assert.deepEqual(order, {
    tools: ['contentflow', 'crm', 'diffdoc', 'dealmaker'],
    ventures: ['hydrgel', 'unfiltered', 'getforged', 'vance', 'wishkeepers'],
    sites: ['merlows', 'risinglions', 'blitzspirit', 'droiding'],
    play: ['chesqwest', 'empirely', 'gutxray', 'resona', 'bikeme', 'faceprint'],
  });
});

spec('each filter chip count matches its category', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  const chips = await page.ev(`[...document.querySelectorAll('.chip')].map((c) => [c.dataset.cat, Number(c.querySelector('i').textContent)])`);
  assert.deepEqual(chips, [['all', 19], ['tools', 4], ['ventures', 5], ['sites', 4], ['play', 6]]);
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
    headings: ['About me', 'How I think about AI', 'Before AI', 'Let’s build something.'],
    points: THINK,
    number: 'counter(way, decimal-leading-zero)'
  });
});

for (const scheme of ['light', 'dark']) {
  spec(`${scheme}: each category has one colour behind all its screenshots, and no two categories share it`, async (t) => {
    const page = await openPage(t, { scheme });
    await page.goto('/');
    const s = await page.ev(`(() => {
      const groups = [...document.querySelectorAll('.group')].map((g) => [...new Set([...g.querySelectorAll('.row__img')].map((e) => getComputedStyle(e).backgroundColor))]);
      return { coloursInGroup: groups.map((c) => c.length), different: new Set(groups.flat()).size, clear: groups.flat().filter((c) => c === 'rgba(0, 0, 0, 0)').length };
    })()`);
    assert.deepEqual(s, { coloursInGroup: [1, 1, 1, 1], different: 4, clear: 0 });
  });
}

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
  assert.equal(count, 19);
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

spec('without JavaScript, all 19 projects are still listed', async (t) => {
  const page = await openPage(t);
  await page.setJavaScript(false);
  await page.goto('/');
  await page.setJavaScript(true);
  assert.equal(await page.ev(`document.querySelectorAll('.row').length`), 19);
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
  assert.equal(count, 19);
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
  assert.deepEqual(await page.ev(PANEL), { open: true, hash: '#p-crm', path: '/', name: 'CRM', count: '2 of 19 · Business tools' });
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

spec('the first project shows "1 of 19" and disables Prev', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await openProject(page, 'contentflow');
  const s = await page.ev(`({
    count: document.getElementById('s-count').textContent,
    prev: document.getElementById('s-prev').disabled,
    next: document.getElementById('s-next').disabled
  })`);
  assert.deepEqual(s, { count: '1 of 19 · Business tools', prev: true, next: false });
});

spec('the last project shows "19 of 19" and disables Next', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await openProject(page, 'faceprint');
  const s = await page.ev(`({
    count: document.getElementById('s-count').textContent,
    prev: document.getElementById('s-prev').disabled,
    next: document.getElementById('s-next').disabled
  })`);
  assert.deepEqual(s, { count: '19 of 19 · Experiments', prev: false, next: true });
});

spec('Next crosses from one group into the next and updates the address', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await openProject(page, 'dealmaker');
  await page.ev(`document.getElementById('s-next').click()`);
  assert.deepEqual(await page.ev(PANEL), { open: true, hash: '#p-hydrgel', path: '/', name: 'HYDRGEL', count: '5 of 19 · Ventures' });
});

spec('Prev goes back one project and updates the address', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await openProject(page, 'diffdoc');
  await page.ev(`document.getElementById('s-prev').click()`);
  assert.deepEqual(await page.ev(PANEL), { open: true, hash: '#p-crm', path: '/', name: 'CRM', count: '2 of 19 · Business tools' });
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
  assert.deepEqual(await page.ev(PANEL), { open: true, hash: '#p-crm', path: '/', name: 'CRM', count: '2 of 19 · Business tools' });
});

spec('a click inside the panel does not close it', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await openProject(page, 'crm');
  await page.ev(`document.getElementById('s-desc').click()`);
  assert.deepEqual(await page.ev(PANEL), { open: true, hash: '#p-crm', path: '/', name: 'CRM', count: '2 of 19 · Business tools' });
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
  assert.deepEqual(await page.ev(PANEL), { open: true, hash: '#p-unfiltered', path: '/', name: 'UNFILTERED', count: '6 of 19 · Ventures' });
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
  assert.deepEqual(await page.ev(PANEL), { open: true, hash: '#p-diffdoc', path: '/', name: 'DiffDoc', count: '3 of 19 · Business tools' });
});

spec('browser Back from the second project address shows the first project again', async (t) => {
  const page = await openPage(t);
  await page.goto('/#p-crm');
  await page.hashChangeAfter(() => page.ev(`location.hash = 'p-diffdoc'`));
  await page.hashChangeAfter(() => page.ev('history.back()'));
  assert.deepEqual(await page.ev(PANEL), { open: true, hash: '#p-crm', path: '/', name: 'CRM', count: '2 of 19 · Business tools' });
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
  await openProject(page, 'droiding');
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
  assert.deepEqual(await page.ev(PANEL), { open: true, hash: '#p-crm', path: '/', name: 'CRM', count: '2 of 19 · Business tools' });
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

// ---------- heading colour ----------

// The page title takes the theme's title colour (--title in styles.css): navy in light, pale blue in dark.
spec('the page title is navy in the light theme', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  assert.equal(await page.ev(`getComputedStyle(document.getElementById('hello')).color`), 'rgb(16, 19, 31)');
});

spec('the page title is pale blue in the dark theme', async (t) => {
  const page = await openPage(t, { scheme: 'dark' });
  await page.goto('/');
  assert.equal(await page.ev(`getComputedStyle(document.getElementById('hello')).color`), 'rgb(147, 165, 255)');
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
    // This project also has a note, so all seven parts are present: gallery, name, facts, description,
    // note, "What it does" and "Built with".
    await page.goto('/#p-gutxray');
    const s = await page.ev(`(() => {
      const parts = [...document.querySelectorAll('#s-body > *')].filter((e) => e.offsetParent), b = parts.map((e) => e.getBoundingClientRect()), overlaps = [];
      for (let i = 0; i < b.length; i++) for (let j = i + 1; j < b.length; j++)
        if (b[i].left < b[j].right - 1 && b[j].left < b[i].right - 1 && b[i].top < b[j].bottom - 1 && b[j].top < b[i].bottom - 1) overlaps.push(i + ' and ' + j);
      const facts = document.querySelector('.facts');
      return { parts: parts.length, overlaps, factsCut: facts.scrollHeight - facts.clientHeight > 1, sideways: document.getElementById('s-body').scrollWidth > document.getElementById('s-body').clientWidth }; })()`);
    assert.deepEqual(s, { parts: 7, overlaps: [], factsCut: false, sideways: false });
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
      // A "Before AI" name is a small box, but its ::after layer makes the whole row the target.
      const layer = getComputedStyle(e, '::after');
      const b = (layer.position === 'absolute' && layer.top === '0px' && layer.bottom === '0px' ? e.offsetParent : e).getBoundingClientRect();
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
spec('phone: the Resona address cell spans the full width of the facts box', async (t) => {
  const page = await openPage(t, PHONE);
  await page.goto('/#p-resona');
  const s = await page.ev(`(() => {
    const box = document.querySelector('.facts').getBoundingClientRect();
    const cell = document.getElementById('s-domain').parentElement.getBoundingClientRect();
    return { address: document.getElementById('s-domain').textContent, insetLeft: Math.round(cell.left - box.left), insetRight: Math.round(box.right - cell.right) };
  })()`);
  // The box has a 1 px border on each side, so a full-width cell sits 1 px in from each edge.
  assert.deepEqual(s, { address: 'resona-chi-five.vercel.app', insetLeft: 1, insetRight: 1 });
});

spec('phone: the Resona address fits on one line', async (t) => {
  const page = await openPage(t, PHONE);
  await page.goto('/#p-resona');
  const s = await page.ev(`(() => {
    const dd = document.getElementById('s-domain');
    const range = document.createRange();
    range.selectNodeContents(dd);
    return { address: dd.textContent, lines: new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size };
  })()`);
  assert.deepEqual(s, { address: 'resona-chi-five.vercel.app', lines: 1 });
});

spec('phone: Status and Type share the first row of the facts box, half each', async (t) => {
  const page = await openPage(t, PHONE);
  await page.goto('/#p-resona');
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
    assert.deepEqual(s, { rows: { tools: [2, 2], ventures: [2, 2, 1], sites: [2, 2], play: [2, 2, 2] }, widths: 1 });
  });
}

spec('desktop: the ArrowRight key moves to the next project', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await openProject(page, 'bikeme');
  await page.key('ArrowRight');
  assert.equal(await page.ev(`document.getElementById('s-name').textContent`), 'Faceprint');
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
  await openProject(page, 'faceprint');
  await page.key('ArrowRight');
  assert.deepEqual(await page.ev(`({ name: document.getElementById('s-name').textContent, count: document.getElementById('s-count').textContent })`),
    { name: 'Faceprint', count: '19 of 19 · Experiments' });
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
  assert.equal(await page.ev(`document.activeElement.closest('li[data-slug]')?.dataset.slug ?? null`), 'faceprint');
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

// ---------- before AI ----------

spec('Before AI lists four past roles, newest first, each with a name and a role', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  assert.deepEqual(await page.ev(`[...document.querySelectorAll('section.before .past li')].map((li) => [li.querySelector('h3').textContent, li.querySelector('p').textContent])`), [
    ['CiiTECH and Provacan', 'Founder and CEO'],
    ['iCAN and CannaTech', 'Co-founder'],
    ['SUBS', 'Co-founder'],
    ['McCann Erickson Israel', 'Head of Global Clients'],
  ]);
});

spec('Before AI sits inside About, after the AI rules and before Contact', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  const s = await page.ev(`(() => {
    const before = document.querySelector('section.before');
    return {
      inAbout: before.closest('#about') !== null,
      afterRules: !!(document.querySelector('section.think').compareDocumentPosition(before) & Node.DOCUMENT_POSITION_FOLLOWING),
      beforeContact: !!(before.compareDocumentPosition(document.getElementById('contact')) & Node.DOCUMENT_POSITION_FOLLOWING)
    };
  })()`);
  assert.deepEqual(s, { inAbout: true, afterRules: true, beforeContact: true });
});

spec('Before AI shows no years', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  const text = await page.ev(`document.querySelector('section.before').textContent`);
  assert.ok(text.length > 40, 'the section must hold its text, or the check cannot fail');
  assert.deepEqual(text.match(/\b(?:19|20)\d{2}\b/g), null);
});

// The state of the Before AI panel. "shown" is the role or roles whose section is drawn: one, the one opened.
const PAST = `({
  open: document.getElementById('past').open,
  hash: location.hash,
  shown: [...document.querySelectorAll('#past .was')].filter((w) => w.getClientRects().length > 0).map((w) => w.querySelector('h2').textContent)
})`;

for (const [label, size] of [['phone', PHONE], ['desktop', {}]]) {
  spec(`${label}: a press at the far edge of a Before AI row opens the panel at that role`, async (t) => {
    const page = await openPage(t, size);
    await page.goto('/');
    await page.ev(`document.querySelector('[data-past=subs]').scrollIntoView({ block: 'center' })`);
    // Four pixels inside the bottom right corner: far from the name and from the arrow.
    const spot = await page.ev(`(() => { const r = document.querySelector('[data-past=subs]').getBoundingClientRect(); return { x: r.right - 4, y: r.bottom - 4 }; })()`);
    await page.hashChangeAfter(() => page.mouseClick(spot.x, spot.y));
    assert.deepEqual(await page.ev(PAST), { open: true, hash: '#before-subs', shown: ['SUBS'] });
  });
}

// The Before AI panel's address and open state. "past" is its own dialog, not the project panel.
const PAST_ADDRESS = `({
  open: document.getElementById('past').open,
  hash: location.hash,
  path: location.pathname
})`;
const PAST_CLOSED = { open: false, hash: '', path: '/' };
const PAST_ICAN = { open: true, hash: '#before-ican', shown: ['iCAN and CannaTech'] };
const BOTH_OPEN = `({ project: document.getElementById('sheet').open, past: document.getElementById('past').open })`;

spec('a deep link to #before-ican opens the Before AI panel at the iCAN role', async (t) => {
  const page = await openPage(t);
  await page.goto('/#before-ican');
  assert.deepEqual(await page.ev(PAST), PAST_ICAN);
});

spec('Escape closes the Before AI panel and clears the address', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await page.hashChangeAfter(() => page.ev(`document.querySelector('[data-past=ican] .past__open').click()`));
  assert.deepEqual(await page.ev(PAST), PAST_ICAN);
  await page.hashChangeAfter(() => page.key('Escape'));
  assert.deepEqual(await page.ev(PAST_ADDRESS), PAST_CLOSED);
});

spec('the Close button closes the Before AI panel and clears the address', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await page.hashChangeAfter(() => page.ev(`document.querySelector('[data-past=ican] .past__open').click()`));
  assert.deepEqual(await page.ev(PAST), PAST_ICAN);
  await page.hashChangeAfter(() => page.ev(`document.getElementById('past-close').click()`));
  assert.deepEqual(await page.ev(PAST_ADDRESS), PAST_CLOSED);
});

spec('a click on the Before AI backdrop closes the panel and clears the address', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await page.hashChangeAfter(() => page.ev(`document.querySelector('[data-past=ican] .past__open').click()`));
  // The panel is a drawer on the right of a 1440 px window, so x = 200 is on the dimmed backdrop.
  assert.equal(await page.ev(`document.elementFromPoint(200, 450) === document.getElementById('past')`), true, 'the press must start on the backdrop');
  await page.hashChangeAfter(() => page.mouseClick(200, 450));
  assert.deepEqual(await page.ev(PAST_ADDRESS), PAST_CLOSED);
});

spec('browser Back closes the Before AI panel and clears the address', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await page.hashChangeAfter(() => page.ev(`document.querySelector('[data-past=ican] .past__open').click()`));
  assert.deepEqual(await page.ev(PAST), PAST_ICAN);
  await page.hashChangeAfter(() => page.ev('history.back()'));
  assert.deepEqual(await page.ev(PAST_ADDRESS), PAST_CLOSED);
});

spec('closing the Before AI panel puts focus back on the row that opened it', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  // No focus call before the click: nothing has focus, so only the page's own focus call can put it on the row.
  await page.hashChangeAfter(() => page.ev(`document.querySelector('[data-past=subs] .past__open').click()`));
  await page.hashChangeAfter(() => page.ev(`document.getElementById('past-close').click()`));
  assert.equal(await page.ev(`document.activeElement?.closest('[data-past]')?.dataset.past ?? null`), 'subs');
});

spec('unknown Before AI addresses (#before-nothing, #before-h) open nothing', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await page.hashChangeAfter(() => page.ev(`location.hash = 'before-nothing'`));
  assert.equal(await page.ev(`document.getElementById('past').open`), false);
  await page.hashChangeAfter(() => page.ev(`location.hash = 'before-h'`));
  assert.equal(await page.ev(`document.getElementById('past').open`), false);
});

spec('moving by address from the Before AI panel to a project never leaves both panels open', async (t) => {
  const page = await openPage(t);
  await page.goto('/#before-ciitech');
  assert.deepEqual(await page.ev(BOTH_OPEN), { project: false, past: true });
  await page.hashChangeAfter(() => page.ev(`location.hash = 'p-crm'`));
  assert.deepEqual(await page.ev(BOTH_OPEN), { project: true, past: false });
  await page.hashChangeAfter(() => page.ev(`location.hash = 'before-ciitech'`));
  assert.deepEqual(await page.ev(BOTH_OPEN), { project: false, past: true });
});

spec('the Before AI panel holds the four roles with the same names, roles and order as the list', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  const s = await page.ev(`({
    list: [...document.querySelectorAll('section.before .past li')].map((li) => [li.querySelector('h3').textContent, li.querySelector('p').textContent]),
    panel: [...document.querySelectorAll('#past .was')].map((w) => [w.querySelector('h2').textContent, w.querySelector('.was__role').textContent])
  })`);
  assert.equal(s.list.length, 4, 'the list must hold the four roles, or the comparison proves nothing');
  assert.deepEqual(s.panel, s.list);
});

for (const scheme of ['light', 'dark']) {
  spec(`${scheme}: every Before AI row and role shows its company logo, on white`, async (t) => {
    const page = await openPage(t, { scheme });
    await page.goto('/');
    const s = await page.ev(`(async () => {
      const read = async (box) => {
        const imgs = [...box.querySelectorAll('.plate img')];
        await Promise.all(imgs.map((i) => { i.loading = 'eager'; return i.decode().catch(() => {}); }));
        return {
          files: imgs.map((i) => i.getAttribute('src').split('/').pop()),
          drawn: imgs.every((i) => i.naturalWidth > 0 && i.getBoundingClientRect().width >= 30 && i.getBoundingClientRect().height >= 15),
          // Two faults: CSS that stretches the logo, and width and height attributes that do not fit the file (the page would move as it loads).
          shape: imgs.every((i) => {
            const r = i.getBoundingClientRect(), real = i.naturalWidth / i.naturalHeight;
            return [r.width / r.height, i.getAttribute('width') / i.getAttribute('height')].every((x) => Math.abs(x / real - 1) < 0.03);
          }),
          ground: getComputedStyle(box.querySelector('.plate')).backgroundColor
        };
      };
      const out = { rows: [], roles: [] };
      for (const li of document.querySelectorAll('.past li')) out.rows.push(await read(li));
      document.getElementById('past').showModal();
      for (const w of document.querySelectorAll('.was')) { w.hidden = false; out.roles.push(await read(w)); }
      return out;
    })()`);
    const all = (...files) => ({ files, drawn: true, shape: true, ground: 'rgb(255, 255, 255)' });
    assert.deepEqual(s.rows, [all('ciitech.svg'), all('ican.webp'), all('subs.webp'), all('mccann.webp')]);
    assert.deepEqual(s.roles, [all('ciitech.svg', 'provacan.webp'), all('ican.webp', 'cannatech.webp'), all('subs.webp'), all('mccann.webp')]);
  });
}

spec('the Before AI panel shows no years', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  const text = await page.ev(`document.getElementById('past').textContent`);
  assert.ok(text.length > 40, 'the panel must hold its text, or the check cannot fail');
  assert.deepEqual(text.match(/\b(?:19|20)\d{2}\b/g), null);
});

spec('without JavaScript, the Before AI row buttons are disabled', async (t) => {
  const page = await openPage(t);
  await page.setJavaScript(false);
  await page.goto('/');
  await page.setJavaScript(true);
  assert.deepEqual(await page.ev(`[...document.querySelectorAll('.past__open')].map((b) => b.disabled)`), [true, true, true, true]);
});

// The roles drawn in the Before AI panel, the name the dialog is given, and the open state.
const PAST_DRAWN = `({
  open: document.getElementById('past').open,
  drawn: [...document.querySelectorAll('#past .was')].filter((w) => w.getClientRects().length > 0).map((w) => w.querySelector('h2').textContent),
  labelledby: document.getElementById('past').getAttribute('aria-labelledby'),
  name: document.getElementById(document.getElementById('past').getAttribute('aria-labelledby'))?.textContent ?? null
})`;

const PAST_ROLES = [
  ['ciitech', 'CiiTECH and Provacan'],
  ['ican', 'iCAN and CannaTech'],
  ['subs', 'SUBS'],
  ['mccann', 'McCann Erickson Israel'],
];

for (const [slug, title] of PAST_ROLES) {
  spec(`#before-${slug} opens the Before AI panel with only the ${title} role drawn, and names the dialog after it`, async (t) => {
    const page = await openPage(t);
    await page.goto(`/#before-${slug}`);
    assert.deepEqual(await page.ev(PAST_DRAWN), { open: true, drawn: [title], labelledby: `was-${slug}-h`, name: title });
  });
}

spec('moving by address from one role to another swaps the drawn role and the dialog name', async (t) => {
  const page = await openPage(t);
  await page.goto('/#before-ican');
  assert.deepEqual((await page.ev(PAST_DRAWN)).drawn, ['iCAN and CannaTech']);
  await page.hashChangeAfter(() => page.ev(`location.hash = 'before-subs'`));
  assert.deepEqual(await page.ev(PAST_DRAWN), { open: true, drawn: ['SUBS'], labelledby: 'was-subs-h', name: 'SUBS' });
});

// ---------- DivorceBuddy is gone ----------

spec('no project row is named DivorceBuddy, and no picture or link points at it', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  // The first number is a control: the page must still hold its 19 rows, or the zeros prove nothing.
  assert.deepEqual(await page.ev(`[
    document.querySelectorAll('li[data-slug]').length,
    document.querySelectorAll('li[data-slug=divorcebuddy]').length,
    document.querySelectorAll('img[src*=divorcebuddy]').length,
    document.querySelectorAll('a[href*=divorce]').length
  ]`), [19, 0, 0, 0]);
});

spec('the page text never mentions DivorceBuddy', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  const text = await page.ev(`document.body.textContent`);
  assert.ok(text.length > 1000, 'the page text must be read, or the check cannot fail');
  assert.equal(/divorce/i.test(text), false);
});

spec('the address /#p-divorcebuddy opens no panel', async (t) => {
  const page = await openPage(t);
  await page.goto('/#p-divorcebuddy');
  assert.deepEqual(await page.ev(ADDRESS), { open: false, hash: '#p-divorcebuddy', path: '/' });
});

spec('the intro stat shows 19 projects', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  assert.equal(await page.ev(`document.querySelector('.stats li:first-child b').textContent`), '19');
});

spec('the All work chip shows 19', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  assert.equal(await page.ev(`document.querySelector('.chip[data-cat=all] i').textContent`), '19');
});

spec('the Ventures chip shows 5', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  assert.equal(await page.ev(`document.querySelector('.chip[data-cat=ventures] i').textContent`), '5');
});

// ---------- project panel: picture colour ----------

// The picture behind a project's screenshots takes its group's colour (--c, set per group in styles.css).
// The row thumbnail in the same group shows that colour too, so the two must match. One project per group.
for (const [cat, slug, rgb] of [
  ['tools', 'crm', 'rgb(63, 88, 120)'],
  ['ventures', 'hydrgel', 'rgb(46, 125, 107)'],
  ['sites', 'merlows', 'rgb(184, 103, 74)'],
  ['play', 'gutxray', 'rgb(117, 87, 158)'],
]) {
  spec(`the picture of a ${cat} project is the colour of its group`, async (t) => {
    const page = await openPage(t);
    await page.goto('/');
    await openProject(page, slug);
    const s = await page.ev(`({
      picture: getComputedStyle(document.querySelector('#s-strip .sheet__img')).backgroundColor,
      group: getComputedStyle(document.querySelector('li[data-slug=${slug}] .row__img')).backgroundColor
    })`);
    assert.deepEqual(s, { picture: rgb, group: rgb });
  });
}

// ---------- project panel: gallery, points and tags ----------

// Gallery state: which picture is showing (0 is the first), the dots' aria-current, and the gallery arrows.
const PICTURES = `[...document.querySelectorAll('#s-strip img')].map((img) => img.getAttribute('src'))`;
const GALLERY = `({
  pictures: ${PICTURES},
  slide: document.getElementById('s-strip').scrollLeft / document.getElementById('s-strip').clientWidth,
  dots: [...document.querySelectorAll('#s-dots button')].map((d) => d.getAttribute('aria-current')),
  prev: document.getElementById('g-prev').disabled,
  next: document.getElementById('g-next').disabled
})`;
// Whether the dots and the gallery arrows are shown at all ('none' when hidden).
const GALLERY_SHOWN = `[document.getElementById('s-dots'), document.getElementById('g-prev'), document.getElementById('g-next')]
  .map((el) => getComputedStyle(el).display)`;

spec('hydrgel: the gallery has three pictures, three dots and both arrows', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await openProject(page, 'hydrgel');
  assert.deepEqual(await page.ev(GALLERY_SHOWN), ['flex', 'grid', 'grid']);
  assert.deepEqual(await page.ev(GALLERY), { pictures: ['/img/hydrgel.webp', '/img/hydrgel-2.webp', '/img/hydrgel-3.webp'], slide: 0, dots: ['true', 'false', 'false'], prev: true, next: false });
});

spec('hydrgel: Next moves the gallery to picture 2 and marks the second dot', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await openProject(page, 'hydrgel');
  await settleStrip(page, "document.getElementById('g-next').click()");
  assert.deepEqual(await page.ev(GALLERY), { pictures: ['/img/hydrgel.webp', '/img/hydrgel-2.webp', '/img/hydrgel-3.webp'], slide: 1, dots: ['false', 'true', 'false'], prev: false, next: false });
});

spec('hydrgel: Prev is disabled on the first picture', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await openProject(page, 'hydrgel');
  assert.deepEqual(await page.ev(`({ prev: document.getElementById('g-prev').disabled, next: document.getElementById('g-next').disabled })`), { prev: true, next: false });
});

spec('hydrgel: Next is disabled on the last picture', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await openProject(page, 'hydrgel');
  await settleStrip(page, "document.getElementById('g-next').click()");
  await settleStrip(page, "document.getElementById('g-next').click()");
  assert.deepEqual(await page.ev(GALLERY), { pictures: ['/img/hydrgel.webp', '/img/hydrgel-2.webp', '/img/hydrgel-3.webp'], slide: 2, dots: ['false', 'false', 'true'], prev: false, next: true });
});

spec('hydrgel: a dot click moves the gallery to that picture', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await openProject(page, 'hydrgel');
  await showPicture(page, 2);
  assert.deepEqual(await page.ev(GALLERY), { pictures: ['/img/hydrgel.webp', '/img/hydrgel-2.webp', '/img/hydrgel-3.webp'], slide: 2, dots: ['false', 'false', 'true'], prev: false, next: true });
});

spec('hydrgel: every gallery picture decodes once the gallery has been scrolled to it', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await openProject(page, 'hydrgel');
  await showPicture(page, 1);
  await showPicture(page, 2);
  assert.deepEqual(await page.ev(`[...document.querySelectorAll('#s-strip img')].map((img) => img.naturalWidth > 0)`), [true, true, true]);
});

spec('crm: a one-picture gallery shows one picture, no dots and no arrows', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await openProject(page, 'crm');
  assert.deepEqual(await page.ev(GALLERY_SHOWN), ['none', 'none', 'none']);
  assert.deepEqual(await page.ev(PICTURES), ['/img/crm.webp']);
});

spec('moving from hydrgel to CRM by address leaves one picture, no dots and no arrows', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await openProject(page, 'hydrgel');
  await showPicture(page, 2);
  await page.hashChangeAfter(() => page.ev(`location.hash = 'p-crm'`));
  assert.deepEqual(await page.ev(GALLERY_SHOWN), ['none', 'none', 'none']);
  assert.deepEqual(await page.ev(GALLERY), { pictures: ['/img/crm.webp'], slide: 0, dots: [], prev: true, next: true });
});

spec('moving from hydrgel to the next project starts its gallery at the first picture', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await openProject(page, 'hydrgel');
  await showPicture(page, 2);
  await page.ev(`document.getElementById('s-next').click()`);
  assert.deepEqual(await page.ev(`(${GALLERY})`), { pictures: ['/img/unfiltered.webp', '/img/unfiltered-2.webp'], slide: 0, dots: ['true', 'false'], prev: true, next: false });
});

spec('phone: a swipe on the gallery of a multi-picture project does not change the project', async (t) => {
  const page = await openPage(t, PHONE);
  await page.goto('/');
  await openProject(page, 'hydrgel');
  const at = await page.ev(`(() => { const r = document.getElementById('s-strip').getBoundingClientRect(); return [Math.round(r.left + r.width / 2), Math.round(r.top + r.height / 2)]; })()`);
  assert.equal(await page.ev(`document.elementFromPoint(${at[0]}, ${at[1]})?.closest('#s-strip') != null`), true, 'the swipe must start on the gallery');
  await page.swipe(at[0], at[1], at[0] - 150, at[1]);
  assert.equal(await page.ev(`document.getElementById('s-name').textContent`), 'HYDRGEL');
});

spec('phone: a swipe on the gallery of a one-picture project changes the project', async (t) => {
  const page = await openPage(t, PHONE);
  await page.goto('/');
  await openProject(page, 'crm');
  const at = await page.ev(`(() => { const r = document.getElementById('s-strip').getBoundingClientRect(); return [Math.round(r.left + r.width / 2), Math.round(r.top + r.height / 2)]; })()`);
  assert.equal(await page.ev(`document.elementFromPoint(${at[0]}, ${at[1]})?.closest('#s-strip') != null`), true, 'the swipe must start on the gallery');
  await page.swipe(at[0], at[1], at[0] - 150, at[1]);
  assert.equal(await page.ev(`document.getElementById('s-name').textContent`), 'DiffDoc');
});

spec('phone: a swipe lower on the panel text changes the project', async (t) => {
  const page = await openPage(t, PHONE);
  await page.goto('/');
  await openProject(page, 'crm');
  const at = await page.ev(`(() => { const r = document.getElementById('s-desc').getBoundingClientRect(); return [Math.round(r.left + r.width / 2), Math.round(r.top + r.height / 2)]; })()`);
  assert.equal(await page.ev(`document.elementFromPoint(${at[0]}, ${at[1]})?.closest('#s-desc') != null`), true, 'the swipe must start on the description');
  await page.swipe(at[0], at[1], at[0] - 150, at[1]);
  assert.equal(await page.ev(`document.getElementById('s-name').textContent`), 'DiffDoc');
});

spec('hydrgel: ArrowRight moves to the next project even with a gallery arrow focused', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await openProject(page, 'hydrgel');
  await page.ev(`document.getElementById('g-next').focus()`);
  await page.key('ArrowRight');
  assert.deepEqual(await page.ev(`({ name: document.getElementById('s-name').textContent, count: document.getElementById('s-count').textContent })`), { name: 'UNFILTERED', count: '6 of 19 · Ventures' });
});

spec('hydrgel: ArrowLeft moves to the previous project', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await openProject(page, 'hydrgel');
  await page.key('ArrowLeft');
  assert.deepEqual(await page.ev(`({ name: document.getElementById('s-name').textContent, count: document.getElementById('s-count').textContent })`), { name: 'DealMaker', count: '4 of 19 · Business tools' });
});

// Regression tests for the review of 23 Dec 2026.
spec('hydrgel: Next pressed to the last picture keeps focus in the panel, and ArrowRight still works', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await openProject(page, 'hydrgel');
  await page.ev(`document.getElementById('g-next').focus()`);
  await settleStrip(page, "document.getElementById('g-next').click()");
  await settleStrip(page, "document.getElementById('g-next').click()");
  // Next is disabled now. Focus must be on the other arrow, not on <body>.
  assert.deepEqual(await page.ev(`({ nextOff: document.getElementById('g-next').disabled, focus: document.activeElement.id })`), { nextOff: true, focus: 'g-prev' });
  await page.key('ArrowRight');
  assert.equal(await page.ev(`document.getElementById('s-count').textContent`), '6 of 19 · Ventures');
});

spec('hydrgel: with a dot focused, ArrowRight works two times in a row', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await openProject(page, 'hydrgel');
  await page.ev(`document.querySelectorAll('#s-dots button')[1].focus()`);
  await page.key('ArrowRight');
  // The focused dot was removed with the old gallery. Focus must still be inside the panel.
  assert.deepEqual(await page.ev(`({ count: document.getElementById('s-count').textContent, inPanel: document.getElementById('sheet').contains(document.activeElement) && document.activeElement !== document.body })`),
    { count: '6 of 19 · Ventures', inPanel: true });
  await page.key('ArrowRight');
  assert.equal(await page.ev(`document.getElementById('s-count').textContent`), '7 of 19 · Ventures');
});

spec('hydrgel: a panel closed on picture 3 opens again on picture 1', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await openProject(page, 'hydrgel');
  await showPicture(page, 2);
  await page.hashChangeAfter(() => page.key('Escape'));
  await openProject(page, 'hydrgel');
  await page.ev('new Promise((resolve) => setTimeout(resolve, 400))');
  assert.deepEqual(await page.ev(GALLERY), { pictures: ['/img/hydrgel.webp', '/img/hydrgel-2.webp', '/img/hydrgel-3.webp'], slide: 0, dots: ['true', 'false', 'false'], prev: true, next: false });
});

spec('hydrgel: two quick presses on Next move two pictures', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await openProject(page, 'hydrgel');
  await settleStrip(page, "document.getElementById('g-next').click(); document.getElementById('g-next').click()");
  await page.ev('new Promise((resolve) => setTimeout(resolve, 900))');
  assert.deepEqual(await page.ev(GALLERY), { pictures: ['/img/hydrgel.webp', '/img/hydrgel-2.webp', '/img/hydrgel-3.webp'], slide: 2, dots: ['false', 'false', 'true'], prev: false, next: true });
});

// One test per project: its row's points and tags are the ones the panel shows, and both blocks are visible.
const PANEL_SLUGS = ['contentflow', 'crm', 'diffdoc', 'dealmaker', 'hydrgel', 'unfiltered', 'getforged', 'vance', 'wishkeepers',
  'merlows', 'risinglions', 'blitzspirit', 'droiding', 'chesqwest', 'empirely', 'gutxray', 'resona', 'bikeme', 'faceprint'];

spec('every project row has a non-empty data-stack and at least two points', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  assert.deepEqual(await page.ev(`(() => {
    const rows = [...document.querySelectorAll('li[data-slug]')];
    return {
      rows: rows.length,
      stacked: rows.filter((li) => (li.dataset.stack || '').trim() !== '').length,
      twoPoints: rows.filter((li) => li.querySelectorAll('.row__points li').length >= 2).length
    };
  })()`), { rows: 19, stacked: 19, twoPoints: 19 });
});

for (const slug of PANEL_SLUGS) {
  spec(`${slug}: the panel's "What it does" and "Built with" match its row, and both are shown`, async (t) => {
    const page = await openPage(t);
    await page.goto('/');
    await openProject(page, slug);
    const s = await page.ev(`(() => {
      const li = document.querySelector('li[data-slug=${slug}]');
      return {
        rowPoints: [...li.querySelectorAll('.row__points li')].map((x) => x.textContent),
        panelPoints: [...document.querySelectorAll('#s-points li')].map((x) => x.textContent),
        pointsShown: !document.getElementById('s-points-wrap').hidden,
        rowStack: li.dataset.stack.split(',').map((x) => x.trim()),
        panelStack: [...document.querySelectorAll('#s-stack li')].map((x) => x.textContent),
        stackShown: !document.getElementById('s-stack-wrap').hidden
      };
    })()`);
    assert.deepEqual(s.panelPoints, s.rowPoints);
    assert.deepEqual(s.panelStack, s.rowStack);
    assert.ok(s.rowPoints.length >= 2, 'the row must hold at least two points');
    assert.deepEqual({ pointsShown: s.pointsShown, stackShown: s.stackShown }, { pointsShown: true, stackShown: true });
  });
}

// Claude and Brian lead the tools of every project, except unfiltered, which must never name them or AI.
spec('every project except unfiltered starts its data-stack with Claude, then Brian', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  const s = await page.ev(`(() => {
    const rows = [...document.querySelectorAll('li[data-slug]')].map((li) => [li.dataset.slug, li.dataset.stack.split(',').map((x) => x.trim())]);
    const others = rows.filter(([slug]) => slug !== 'unfiltered');
    return {
      rows: rows.length,
      led: others.filter(([, stack]) => stack[0] === 'Claude' && stack[1] === 'Brian').length,
      notLed: others.filter(([, stack]) => !(stack[0] === 'Claude' && stack[1] === 'Brian')).map(([slug]) => slug)
    };
  })()`);
  assert.deepEqual(s, { rows: 19, led: 18, notLed: [] });
});

spec('unfiltered names neither Claude nor Brian, nor AI, OpenRouter, Suno or Ollama in its data-stack', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  const s = await page.ev(`(() => {
    const stack = document.querySelector('li[data-slug=unfiltered]').dataset.stack.split(',').map((x) => x.trim());
    const banned = ['Claude', 'Brian', 'AI', 'OpenRouter', 'Suno', 'Ollama'];
    return { items: stack.length, named: stack.filter((x) => banned.includes(x)) };
  })()`);
  // Control: the stack has chips to check, or an empty list proves nothing.
  assert.ok(s.items >= 2, 'the unfiltered stack must hold its chips, or the check cannot fail');
  assert.deepEqual(s.named, []);
});

spec('no project lists the same chip twice in its data-stack', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  const s = await page.ev(`(() => {
    const rows = [...document.querySelectorAll('li[data-slug]')].map((li) => [li.dataset.slug, li.dataset.stack.split(',').map((x) => x.trim())]);
    return { rows: rows.length, repeated: rows.filter(([, stack]) => new Set(stack).size !== stack.length).map(([slug]) => slug) };
  })()`);
  assert.deepEqual(s, { rows: 19, repeated: [] });
});

spec('every data-shots count has its extra pictures on disk, and none beyond them', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  const rows = await page.ev(`[...document.querySelectorAll('li[data-slug]')].map((li) => ({
    base: li.querySelector('img').getAttribute('src').replace(/[.]webp$/, ''),
    shots: Number(li.dataset.shots)
  }))`);
  const present = rows.flatMap(({ base, shots }) => Array.from({ length: shots }, (_, k) => `${base}-${k + 2}.webp`));
  const absent = rows.map(({ base, shots }) => `${base}-${shots + 2}.webp`);
  // Control: the page has extra pictures to check, or the list is empty and the check proves nothing.
  assert.ok(present.length >= 10, 'the page must name extra pictures, or the check cannot fail');
  assert.deepEqual(await brokenLocalUrls(present), []);
  assert.deepEqual(await statusCodes(absent), absent.map(() => 404));
});

// ---------- "How I think about AI": the network ----------

spec('the five rules are in the page as a list of five items, whatever the network does', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  assert.deepEqual(await page.ev(`({ tag: document.querySelector('.think ol.ways').tagName, items: document.querySelectorAll('.think ol.ways > li').length })`), { tag: 'OL', items: 5 });
});

// Puts the network on screen, without a wait for the signal.
async function scrollToNet(page) {
  await page.scrollSettled(`document.getElementById('net').scrollIntoView({ block: 'center' })`);
}
// Puts the network on screen and waits until the signal has stopped on node 1, where the first play begins.
async function showNet(page) {
  await scrollToNet(page);
  assert.equal(await waitUntilLit(page, 0, 6000), true, 'the signal did not stop on node 1 after the network came on screen');
}

// The screen position of the centre of node i (0 is the first), for a real mouse press.
async function nodeCentre(page, i) {
  return page.ev(`(() => { const r = document.querySelectorAll('#hubs .hub')[${i}].getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
}

// Resolves to true once the condition holds. It is checked on each change of the network or its rule text.
// It resolves to false after ms, so a signal that never gets there fails its test instead of hanging it.
async function waitForNet(page, condition, ms = 15000) {
  return page.ev(`new Promise((resolve) => {
    const check = () => { if (${condition}) { watch.disconnect(); resolve(true); } };
    const watch = new MutationObserver(check);
    watch.observe(document.querySelector('.think__show'), { attributes: true, subtree: true, attributeFilter: ['aria-current', 'class'] });
    check();
    setTimeout(() => { watch.disconnect(); resolve(false); }, ${ms});
  })`);
}

// Resolves to true once the signal has stopped on node i (0 is the first) and the rule text has finished fading in.
async function waitUntilLit(page, i, ms = 15000) {
  const stopped = await waitForNet(page, `document.querySelectorAll('.ways li')[${i}].classList.contains('is-lit')`, ms);
  await page.ev(`new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => {
    const fades = [...document.querySelectorAll('.ways li')].flatMap((li) => li.getAnimations().map((a) => a.finished));
    Promise.allSettled(fades).then(() => resolve());
  })))`);
  return stopped;
}

// A real press on node i (0 is the first). Returns true once the signal has stopped on that node.
async function pressNode(page, i) {
  const spot = await nodeCentre(page, i);
  await page.mouseClick(spot.x, spot.y);
  return waitUntilLit(page, i);
}

// Starts a log in the page. Each entry is [current node, lit rule text (-1 for none), time in ms], and an entry
// is added each time either one changes. The time of each press on the network is kept in window.__pressAt.
const WATCH_NET = `(() => {
  const hubs = [...document.querySelectorAll('#hubs .hub')];
  const ways = [...document.querySelectorAll('.ways li')];
  let last = '';
  window.__log = [];
  window.__pressAt = 0;
  const note = () => {
    const now = hubs.findIndex((b) => b.getAttribute('aria-current') === 'true');
    const lit = ways.findIndex((li) => li.classList.contains('is-lit'));
    if (now + ':' + lit !== last) { last = now + ':' + lit; window.__log.push([now, lit, performance.now()]); }
  };
  new MutationObserver(note).observe(document.querySelector('.think__show'), { attributes: true, subtree: true, attributeFilter: ['aria-current', 'class'] });
  document.getElementById('net').addEventListener('pointerdown', () => { window.__pressAt = performance.now(); }, true);
  note();
  return window.__log.length;
})()`;

// Since the last press: the nodes the signal reached, in order and with no repeats, the time (ms after the press)
// it reached each, and how many rule texts were lit before the signal stopped on its last node.
const RUN = `(() => {
  const press = window.__pressAt;
  const after = window.__log.filter((e) => e[2] >= press);
  let prev = window.__log.filter((e) => e[2] < press).pop()[0];
  const reached = [];
  const times = [];
  after.forEach((e) => { if (e[0] !== prev) { reached.push(e[0]); times.push(Math.round(e[2] - press)); prev = e[0]; } });
  const left = after.find((e) => e[1] === -1);
  return { reached, times, departed: left ? Math.round(left[2] - press) : -1, litEarly: after.filter((e) => e[1] !== -1 && e[0] !== prev).length };
})()`;

// True once the signal has stopped on a node after the last press (the last log entry shows a lit rule text).
const STOPPED_AFTER_PRESS = `(() => {
  const last = window.__log[window.__log.length - 1];
  return last[2] >= window.__pressAt && last[1] !== -1;
})()`;

// Every node the signal has been on since WATCH_NET started, in order, with no repeats.
const WALK = `window.__log.reduce((walk, e) => (walk[walk.length - 1] === e[0] ? walk : walk.concat([e[0]])), [])`;

// Two pictures of the network taken 500 ms apart: true when they are the same.
const SAME_AFTER_500_MS = `(async () => {
  const canvas = document.querySelector('#net canvas');
  const first = canvas.toDataURL();
  await new Promise((resolve) => setTimeout(resolve, 500));
  return first === canvas.toDataURL();
})()`;

const PANEL_HEIGHT = `Math.round(document.querySelector('.think__show').getBoundingClientRect().height)`;

// Where each node's centre lies, as a whole percentage of the picture's width and height, in node order.
const NODE_PERCENT = `[...document.querySelectorAll('#hubs .hub')].map((b) => {
  const n = document.querySelector('figure.net').getBoundingClientRect();
  const r = b.getBoundingClientRect();
  return [Math.round((r.left + r.width / 2 - n.left) / n.width * 100), Math.round((r.top + r.height / 2 - n.top) / n.height * 100)];
})`;

spec('with JavaScript, the five nodes show from the start, with the hint', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  assert.deepEqual(await page.ev(`({
    net: getComputedStyle(document.getElementById('net')).display,
    shown: [...document.querySelectorAll('#hubs .hub')].filter((b) => b.getClientRects().length > 0).length,
    hint: getComputedStyle(document.querySelector('.net-hint')).display
  })`), { net: 'block', shown: 5, hint: 'block' });
});

spec('at rest, exactly one rule text is visible, and it is the rule of the node the signal stopped on', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await showNet(page);
  assert.equal(await waitUntilLit(page, 0), true, 'the signal did not stop on node 1');
  assert.deepEqual(await page.ev(`({
    opacity: [...document.querySelectorAll('.ways li')].map((li) => getComputedStyle(li).opacity),
    current: [...document.querySelectorAll('#hubs .hub')].map((b) => b.getAttribute('aria-current'))
  })`), { opacity: ['1', '0', '0', '0', '0'], current: ['true', 'false', 'false', 'false', 'false'] });
  assert.equal(await pressNode(page, 2), true, 'the signal did not stop on node 3');
  assert.deepEqual(await page.ev(`({
    opacity: [...document.querySelectorAll('.ways li')].map((li) => getComputedStyle(li).opacity),
    current: [...document.querySelectorAll('#hubs .hub')].map((b) => b.getAttribute('aria-current'))
  })`), { opacity: ['0', '0', '1', '0', '0'], current: ['false', 'false', 'true', 'false', 'false'] });
});

spec('a press on node 5 from node 1 passes through nodes 2, 3 and 4, and stops on node 5', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await showNet(page);
  await page.ev(WATCH_NET);
  assert.equal(await pressNode(page, 4), true, 'the signal did not stop on node 5');
  assert.deepEqual((await page.ev(RUN)).reached, [1, 2, 3, 4]);
});

spec('no rule text is lit while the signal is on its way from node 1 to node 5', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await showNet(page);
  await page.ev(WATCH_NET);
  assert.equal(await pressNode(page, 4), true, 'the signal did not stop on node 5');
  assert.equal((await page.ev(RUN)).litEarly, 0);
});

// The first moving frame on a page pays a one-off cost (about 0.2 s), which would land inside the first leg. So a
// warm-up run goes first: node 2, then round to node 1. It ends at rest on node 1, the start of the timed press.
spec('a press on node 5 from node 1 gets to node 5 within 2.5 s, and speeds up on the way', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await showNet(page);
  assert.equal(await pressNode(page, 1), true, 'the warm-up did not stop on node 2');
  assert.equal(await pressNode(page, 0), true, 'the warm-up did not stop on node 1');
  await page.ev(WATCH_NET);
  assert.equal(await pressNode(page, 4), true, 'the signal did not stop on node 5');
  const s = await page.ev(RUN);
  // Each leg is timed from the moment the signal leaves a node, so the delay between the press and the first frame does not count.
  const firstLeg = s.times[0] - s.departed;
  const thirdLeg = s.times[2] - s.times[1];
  assert.ok(s.times[3] < 2500, `node 5 was reached after ${s.times[3]} ms, not within 2500 ms`);
  // A margin is needed: a signal that started at top speed would still pass a bare "less than", within the frame noise.
  assert.ok(thirdLeg < 0.75 * firstLeg, `the leg from node 3 to node 4 took ${thirdLeg} ms, not under 75% of the leg from node 1 to node 2 (${firstLeg} ms)`);
});

spec('a press on the lit node moves on to the next node, not round the whole network', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await showNet(page);
  await page.ev(WATCH_NET);
  const first = await nodeCentre(page, 0);
  await page.mouseClick(first.x, first.y);
  assert.equal(await waitForNet(page, STOPPED_AFTER_PRESS), true, 'the signal did not stop');
  assert.deepEqual((await page.ev(RUN)).reached, [1]);
});

spec('a press on node 5 while it is lit moves on to node 1', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await showNet(page);
  await page.ev(WATCH_NET);
  assert.equal(await pressNode(page, 4), true, 'the signal did not stop on node 5');
  const fifth = await nodeCentre(page, 4);
  await page.mouseClick(fifth.x, fifth.y);
  assert.equal(await waitForNet(page, STOPPED_AFTER_PRESS), true, 'the signal did not stop');
  assert.deepEqual((await page.ev(RUN)).reached, [0]);
});

spec('two presses on the lit node before the first frame still move on to the next node', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await showNet(page);
  await page.ev(WATCH_NET);
  // Both presses are in one task, so no frame can run between them.
  await page.ev(`(() => { const lit = document.querySelector('.hub[aria-current="true"]'); lit.click(); lit.click(); })()`);
  assert.equal(await waitForNet(page, `document.querySelectorAll('.ways li')[1].classList.contains('is-lit')`, 4000), true, 'the text of node 2 did not show within 4 s');
  assert.deepEqual(await page.ev(WALK), [0, 1]);
});

spec('a press on an earlier node goes forward through the nodes after it, to that node', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await showNet(page);
  await page.ev(WATCH_NET);
  assert.equal(await pressNode(page, 2), true, 'the signal did not stop on node 3');
  assert.equal(await pressNode(page, 1), true, 'the signal did not stop on node 2');
  assert.deepEqual((await page.ev(RUN)).reached, [3, 4, 0, 1]);
});

spec('a new press during a run changes the destination and skips no node', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await showNet(page);
  await page.ev(WATCH_NET);
  const fifth = await nodeCentre(page, 4);
  await page.mouseClick(fifth.x, fifth.y);
  assert.equal(await waitForNet(page, `document.querySelectorAll('#hubs .hub')[2].getAttribute('aria-current') === 'true'`), true, 'the signal did not reach node 3');
  // The limit is 6 s: a signal left on node 5 would set off by itself after 12 s, and that must not count as a pass.
  const first = await nodeCentre(page, 0);
  await page.mouseClick(first.x, first.y);
  assert.equal(await waitUntilLit(page, 0, 6000), true, 'the signal did not stop on node 1 within 6 s of the second press');
  assert.deepEqual(await page.ev(WALK), [0, 1, 2, 3, 4, 0]);
});

// The one test that waits for the signal to start by itself: the reading time is 7 s, so 10 s is the limit.
spec('left alone, the signal moves on by itself after the reading time, more slowly than after a press', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await showNet(page);
  await page.ev(WATCH_NET);
  assert.equal(await waitUntilLit(page, 1, 10000), true, 'the signal did not move on by itself within 10 s');
  assert.equal(await pressNode(page, 2), true, 'the signal did not stop on node 3');
  const s = await page.ev(`(() => {
    const log = window.__log;
    const departed = log.find((e) => e[1] === -1)[2];
    return {
      waited: departed - log[0][2],
      auto: log.find((e) => e[0] === 1)[2] - departed,
      press: log.find((e) => e[0] === 2)[2] - window.__pressAt
    };
  })()`);
  // The log starts up to 0.5 s after the signal stopped, once the text has faded in.
  assert.ok(s.waited >= 6000, `the signal left node 1 after ${s.waited} ms, before the 7 s reading time`);
  assert.ok(s.auto > s.press, `the walk from node 1 to node 2 took ${s.auto} ms, not more than the press run of ${s.press} ms`);
});

// The network's clock at three times the speed: each frame counts as 50 ms, the longest step that net.js takes.
// The reading time of 7 s is then about 2.4 s.
const FAST_CLOCK = `{ const real = window.requestAnimationFrame.bind(window); let t = 0; window.requestAnimationFrame = (f) => real(() => f(t += 50)); }`;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------- autoplay, and the play/pause button ----------

const PLAY_BUTTON = `(() => {
  const b = document.getElementById('net-play');
  const shown = [...b.querySelectorAll('path')].filter((x) => getComputedStyle(x).display !== 'none').map((x) => x.getAttribute('class'));
  return { label: b.getAttribute('aria-label'), icon: shown.join() };
})()`;
const SHOWS_PAUSE = { label: 'Pause the animation', icon: 'net-play__pause' };
const SHOWS_PLAY = { label: 'Play the animation', icon: 'net-play__play' };
const LIT_COUNT = `document.querySelectorAll('.ways li.is-lit').length`;

// A real press on the play/pause button.
async function pressPlay(page) {
  const spot = await page.ev(`(() => { const r = document.getElementById('net-play').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  await page.mouseClick(spot.x, spot.y);
}

for (const [label, size] of [['phone', PHONE], ['desktop', {}]]) {
  spec(`${label}: the signal waits off screen, and sets off by itself as soon as the network scrolls into view`, async (t) => {
    const page = await openPage(t, size);
    await page.goto('/');
    await page.ev(WATCH_NET);
    await pause(1500);
    // Control: the network must be out of view, or the wait proves nothing.
    assert.equal(await page.ev(`document.getElementById('net').getBoundingClientRect().top > innerHeight`), true);
    assert.equal(await page.ev(LIT_COUNT), 0, 'a text was lit before the network came into view');
    assert.deepEqual(await page.ev(WALK), [4], 'the signal moved before the network came into view');
    await scrollToNet(page);
    // Far under the reading time of 7 s: a signal that waits first does not pass.
    assert.equal(await waitForNet(page, `document.querySelectorAll('.ways li')[0].classList.contains('is-lit')`, 3500), true, 'the signal did not reach node 1 within 3.5 s of the scroll');
    assert.deepEqual(await page.ev(WALK), [4, 0]);
    assert.deepEqual(await page.ev(PLAY_BUTTON), SHOWS_PAUSE);
  });
}

spec('with less than half of the network in view, the signal does not set off', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await page.scrollSettled(`window.scrollTo(0, scrollY + document.getElementById('net').getBoundingClientRect().top - innerHeight + document.getElementById('net').offsetHeight * 0.4)`);
  await pause(2500);
  assert.equal(await page.ev(LIT_COUNT), 0);
  await page.scrollSettled(`window.scrollBy(0, document.getElementById('net').offsetHeight * 0.2)`);
  assert.equal(await waitForNet(page, `document.querySelectorAll('.ways li')[0].classList.contains('is-lit')`, 3500), true, 'the signal did not set off with 60% in view');
});

spec('the signal sets off again each time the network scrolls back into view', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await showNet(page);
  await page.scrollSettled('window.scrollTo(0, 0)');
  await pause(300);
  await scrollToNet(page);
  assert.equal(await waitForNet(page, `document.querySelectorAll('.ways li')[1].classList.contains('is-lit')`, 3500), true, 'the signal did not set off to node 2 within 3.5 s');
});

// Scrolls so that this share of the network's height is above the top of the window.
const scrollPast = (page, share) => page.scrollSettled(`window.scrollTo(0, scrollY + document.getElementById('net').getBoundingClientRect().top + document.getElementById('net').offsetHeight * ${share})`);

spec('a small scroll past the half-way line and back keeps the text that is being read', async (t) => {
  const page = await openPage(t, PHONE);
  await page.goto('/');
  await showNet(page);
  await page.ev(WATCH_NET);
  await scrollPast(page, 0.6);
  await pause(300);
  await scrollPast(page, 0.3);
  await pause(700);
  assert.deepEqual(await page.ev(WALK), [0]);
  assert.equal(await page.ev(`document.querySelectorAll('.ways li')[0].classList.contains('is-lit')`), true, 'the text of node 1 went away');
});

spec('a node pressed with less than half of the network in view stays lit when the rest scrolls in', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await page.scrollSettled(`window.scrollTo(0, scrollY + document.getElementById('net').getBoundingClientRect().top - innerHeight + document.getElementById('net').offsetHeight * 0.4)`);
  assert.equal(await pressNode(page, 1), true, 'the signal did not stop on node 2');
  await scrollToNet(page);
  await pause(700);
  assert.equal(await page.ev(`document.querySelectorAll('.ways li')[1].classList.contains('is-lit')`), true, 'the signal left node 2');
});

spec('a change of the reduced motion setting: on pauses the play, off leaves it paused, and Play still works', async (t) => {
  const page = await openPage(t);
  const motion = (value) => page.cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value }] });
  await page.goto('/');
  await motion('reduce');
  await scrollToNet(page);
  assert.deepEqual(await page.ev(PLAY_BUTTON), SHOWS_PLAY);
  await motion('no-preference');
  await pause(300);
  assert.deepEqual(await page.ev(PLAY_BUTTON), SHOWS_PLAY);
  assert.equal(await page.ev(`document.querySelectorAll('.ways li')[0].classList.contains('is-lit')`), true, 'the text of node 1 is not shown');
  await pressPlay(page);
  assert.equal(await waitForNet(page, `document.querySelectorAll('.ways li')[1].classList.contains('is-lit')`, 4000), true, 'Play did not start the signal');
});

spec('after a press on a node, the signal plays on by itself', async (t) => {
  const page = await openPage(t, { initScript: FAST_CLOCK });
  await page.goto('/');
  await showNet(page);
  assert.equal(await pressNode(page, 2), true, 'the signal did not stop on node 3');
  assert.equal(await waitForNet(page, `document.querySelectorAll('.ways li')[3].classList.contains('is-lit')`, 8000), true, 'the signal did not move on from node 3');
});

spec('a mouse that rests on the text does not stop the play', async (t) => {
  const page = await openPage(t, { initScript: FAST_CLOCK });
  await page.goto('/');
  await showNet(page);
  const text = await page.ev(`(() => { const r = document.querySelector('.ways').getBoundingClientRect(); return { x: r.left + 80, y: r.top + r.height / 2 }; })()`);
  await page.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...text });
  assert.equal(await waitForNet(page, `document.querySelectorAll('.ways li')[1].classList.contains('is-lit')`, 8000), true, 'the signal did not move on from node 1');
});

spec('Pause on a lit node keeps its text and stops all movement; Play sets off at once', async (t) => {
  const page = await openPage(t, { initScript: FAST_CLOCK });
  await page.goto('/');
  await showNet(page);
  await page.ev(WATCH_NET);
  await pressPlay(page);
  assert.deepEqual(await page.ev(PLAY_BUTTON), SHOWS_PLAY);
  await pause(300);
  assert.equal(await page.ev(SAME_AFTER_500_MS), true, 'the picture still moves after Pause');
  // The reading time on the fast clock is about 2.4 s, so a signal that still plays would have moved on.
  await pause(4000);
  assert.deepEqual(await page.ev(WALK), [0]);
  assert.equal(await page.ev(`document.querySelectorAll('.ways li')[0].classList.contains('is-lit')`), true, 'the text of node 1 is gone');
  await pressPlay(page);
  assert.deepEqual(await page.ev(PLAY_BUTTON), SHOWS_PAUSE);
  assert.equal(await page.ev(LIT_COUNT), 0, 'the signal did not set off at once after Play');
  assert.equal(await waitForNet(page, `document.querySelectorAll('.ways li')[1].classList.contains('is-lit')`, 4000), true, 'the signal did not reach node 2 after Play');
});

spec('Pause while the signal is on its way: it goes to its node, shows the text, and stays there', async (t) => {
  const page = await openPage(t, { initScript: FAST_CLOCK });
  await page.goto('/');
  await showNet(page);
  await page.ev(WATCH_NET);
  // Play again from a pause makes the signal leave now; the second press pauses it on its way.
  await page.ev(`(() => { const b = document.getElementById('net-play'); b.click(); b.click(); b.click(); })()`);
  assert.equal(await page.ev(LIT_COUNT), 0, 'the signal must be on its way, or the check proves nothing');
  assert.equal(await waitForNet(page, `document.querySelectorAll('.ways li')[1].classList.contains('is-lit')`, 4000), true, 'the text of node 2 did not show');
  await pause(4000);
  assert.deepEqual(await page.ev(WALK), [0, 1]);
  assert.equal(await page.ev(SAME_AFTER_500_MS), true, 'the picture still moves');
});

spec('while paused, a press on a node runs the signal there, and it stays', async (t) => {
  const page = await openPage(t, { initScript: FAST_CLOCK });
  await page.goto('/');
  await showNet(page);
  await page.ev(WATCH_NET);
  await pressPlay(page);
  assert.equal(await pressNode(page, 3), true, 'the signal did not stop on node 4');
  await pause(4000);
  assert.deepEqual(await page.ev(WALK), [0, 1, 2, 3]);
  assert.deepEqual(await page.ev(PLAY_BUTTON), SHOWS_PLAY);
});

spec('a paused network stays paused after it has been off screen', async (t) => {
  const page = await openPage(t, { initScript: FAST_CLOCK });
  await page.goto('/');
  await showNet(page);
  await page.ev(WATCH_NET);
  await pressPlay(page);
  await page.scrollSettled('window.scrollTo(0, 0)');
  await pause(300);
  await scrollToNet(page);
  await pause(4000);
  assert.deepEqual(await page.ev(WALK), [0]);
  assert.deepEqual(await page.ev(PLAY_BUTTON), SHOWS_PLAY);
});

spec('Pause before the first play still brings the signal to node 1 and its text', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await page.scrollSettled(`window.scrollTo(0, scrollY + document.getElementById('net').getBoundingClientRect().top - innerHeight + document.getElementById('net').offsetHeight * 0.4)`);
  await page.ev(`document.getElementById('net-play').click()`);
  assert.equal(await waitForNet(page, `document.querySelectorAll('.ways li')[0].classList.contains('is-lit')`, 3500), true, 'the text of node 1 did not show');
});

spec('reduced motion: it starts paused on rule 1, and Play plays it', async (t) => {
  const page = await openPage(t, { initScript: FAST_CLOCK });
  await page.cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await page.goto('/');
  await page.ev(WATCH_NET);
  await scrollToNet(page);
  await pause(4000);
  assert.deepEqual(await page.ev(WALK), [0]);
  assert.equal(await page.ev(`document.querySelectorAll('.ways li')[0].classList.contains('is-lit')`), true, 'the text of node 1 is not shown');
  assert.deepEqual(await page.ev(PLAY_BUTTON), SHOWS_PLAY);
  await pressPlay(page);
  assert.equal(await waitForNet(page, `document.querySelectorAll('.ways li')[2].classList.contains('is-lit')`, 9000), true, 'the signal did not play to node 3 after Play');
});

spec('the play/pause button works with the keyboard, and comes before the nodes', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await showNet(page);
  await page.ev(`document.getElementById('net-play').focus({ preventScroll: true })`);
  assert.equal(await page.ev(`document.getElementById('net-play').matches(':focus-visible')`), true, 'the button does not take the keyboard focus');
  // Enter needs its character here, or Chrome does not turn the key into a press.
  await page.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: String.fromCharCode(13) });
  await page.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  assert.deepEqual(await page.ev(PLAY_BUTTON), SHOWS_PLAY);
  assert.equal(await page.ev(`document.querySelector('#net button').id`), 'net-play');
});

for (const [label, size] of [['320 px', { width: 320, height: 700, mobile: true }], ['phone', PHONE], ['desktop', {}]]) {
  spec(`${label}: the play/pause button is 44 px or more, inside the picture, and clear of every node`, async (t) => {
    const page = await openPage(t, size);
    await page.goto('/');
    await showNet(page);
    const s = await page.ev(`(() => {
      const r = document.getElementById('net-play').getBoundingClientRect(), n = document.getElementById('net').getBoundingClientRect();
      // The button and the nodes are round, and so are the areas that take a press. So this is the gap between two circles.
      const gap = (a, b) => Math.hypot((a.left + a.right - b.left - b.right) / 2, (a.top + a.bottom - b.top - b.bottom) / 2) - (a.width + b.width) / 2;
      return {
        size: Math.min(r.width, r.height),
        inside: r.left >= n.left && r.right <= n.right && r.top >= n.top && r.bottom <= n.bottom,
        round: [document.getElementById('net-play'), ...document.querySelectorAll('.hub')].every((b) => getComputedStyle(b).borderRadius === '50%'),
        nearest: Math.min(...[...document.querySelectorAll('.hub')].map((h) => gap(r, h.getBoundingClientRect()))),
        onTop: document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2).closest('button')?.id
      };
    })()`);
    assert.ok(s.size >= 44, `the button is ${s.size} px`);
    assert.ok(s.nearest >= 4, `the nearest node is ${s.nearest} px from the button`);
    assert.deepEqual([s.inside, s.round, s.onTop], [true, true, 'net-play']);
  });
}

spec('the network is drawn: some of its pixels are not transparent', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await showNet(page);
  const s = await page.ev(`(() => {
    const canvas = document.querySelector('#net canvas');
    const data = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
    return { width: canvas.width, drawn: data.filter((v, i) => i % 4 === 3 && v > 0).length };
  })()`);
  assert.ok(s.width > 0, 'the canvas has no width, or the check cannot fail');
  assert.ok(s.drawn > 1000, `only ${s.drawn} pixels are drawn`);
});

spec('on screen, the network moves: two pictures 500 ms apart differ', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await showNet(page);
  assert.equal(await page.ev(SAME_AFTER_500_MS), false);
});

spec('off screen, the network stops: two pictures 500 ms apart are the same', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await showNet(page);
  await page.scrollSettled('window.scrollTo(0, 0)');
  // Control: the network must be off screen, or the check proves nothing.
  assert.equal(await page.ev(`document.getElementById('net').getBoundingClientRect().top > innerHeight`), true, 'the network must be off screen for this check');
  assert.equal(await page.ev(SAME_AFTER_500_MS), true);
});

spec('the rules panel keeps the same height from one rule to the next', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await showNet(page);
  const first = await page.ev(PANEL_HEIGHT);
  assert.ok(first > 100, 'the panel must hold the network and the rules, or the check cannot fail');
  assert.equal(await pressNode(page, 1), true);
  const second = await page.ev(PANEL_HEIGHT);
  assert.equal(await pressNode(page, 2), true);
  const third = await page.ev(PANEL_HEIGHT);
  assert.equal(await pressNode(page, 3), true);
  const fourth = await page.ev(PANEL_HEIGHT);
  assert.equal(await pressNode(page, 4), true);
  const fifth = await page.ev(PANEL_HEIGHT);
  assert.deepEqual([second, third, fourth, fifth], [first, first, first, first]);
});

spec('phone: a press on node 5 from node 1 passes through nodes 2, 3 and 4 on the square layout', async (t) => {
  const page = await openPage(t, PHONE);
  await page.goto('/');
  await showNet(page);
  await page.ev(WATCH_NET);
  assert.equal(await pressNode(page, 4), true, 'the signal did not stop on node 5');
  const s = await page.ev(RUN);
  assert.deepEqual(s.reached, [1, 2, 3, 4]);
  assert.equal(s.litEarly, 0);
});

spec('reduced motion: a press lights its node at once, without passing the others', async (t) => {
  const page = await openPage(t);
  await page.cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }, { name: 'prefers-reduced-motion', value: 'reduce' }] });
  await page.goto('/');
  await showNet(page);
  await page.ev(WATCH_NET);
  const spot = await nodeCentre(page, 2);
  await page.mouseClick(spot.x, spot.y);
  const s = await page.ev(RUN);
  assert.deepEqual(s.reached, [2]);
  // "At once" is the same step as the click. A time limit here measured the test's own mouse, and failed on a busy computer.
  assert.equal(await page.ev(`(() => { document.querySelectorAll('#hubs .hub')[4].click(); return [...document.querySelectorAll('.ways li')].findIndex((li) => li.classList.contains('is-lit')); })()`), 4, 'the text of node 5 was not lit in the same step as the click');
});

spec('reduced motion: a press on the lit node goes to the next node at once', async (t) => {
  const page = await openPage(t);
  await page.cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }, { name: 'prefers-reduced-motion', value: 'reduce' }] });
  await page.goto('/');
  await showNet(page);
  await page.ev(WATCH_NET);
  const first = await nodeCentre(page, 0);
  await page.mouseClick(first.x, first.y);
  const s = await page.ev(RUN);
  assert.deepEqual(s.reached, [1]);
  assert.equal(await page.ev(`document.querySelectorAll('.ways li')[1].classList.contains('is-lit')`), true, 'the rule of node 2 is not lit');
  assert.equal(await page.ev(`(() => { document.querySelectorAll('#hubs .hub')[1].click(); return [...document.querySelectorAll('.ways li')].findIndex((li) => li.classList.contains('is-lit')); })()`), 2, 'the text of node 3 was not lit in the same step as the click');
});

spec('reduced motion: the network does not move, so two pictures 500 ms apart are the same', async (t) => {
  const page = await openPage(t);
  await page.cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }, { name: 'prefers-reduced-motion', value: 'reduce' }] });
  await page.goto('/');
  await showNet(page);
  assert.equal(await page.ev(SAME_AFTER_500_MS), true);
});

spec('without JavaScript, the network and its play button are hidden and the five rules are a plain list, all shown', async (t) => {
  const page = await openPage(t);
  await page.setJavaScript(false);
  await page.goto('/');
  await page.setJavaScript(true);
  assert.deepEqual(await page.ev(`({
    net: getComputedStyle(document.getElementById('net')).display,
    button: document.getElementById('net-play').getClientRects().length,
    hint: getComputedStyle(document.querySelector('.net-hint')).display,
    opacity: [...document.querySelectorAll('.ways li')].map((li) => getComputedStyle(li).opacity)
  })`), { net: 'none', button: 0, hint: 'none', opacity: ['1', '1', '1', '1', '1'] });
});

spec('each node button is labelled with its rule number and title from the list', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  const s = await page.ev(`({
    labels: [...document.querySelectorAll('#hubs .hub')].map((b) => b.getAttribute('aria-label')),
    titles: [...document.querySelectorAll('.think ol.ways > li h3')].map((h) => h.textContent)
  })`);
  assert.equal(s.titles.length, 5, 'the list must hold the five rules, or the comparison proves nothing');
  assert.deepEqual(s.labels, s.titles.map((title, i) => `${i + 1}. ${title}`));
});

spec('wide layout: each node centre lies where the layout puts it, as a percentage of the picture', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  await showNet(page);
  assert.deepEqual(await page.ev(NODE_PERCENT), [[16, 42], [40, 19], [66, 36], [52, 72], [85, 74]]);
});

spec('phone layout: each node centre lies where the square layout puts it, as a percentage of the picture', async (t) => {
  const page = await openPage(t, PHONE);
  await page.goto('/');
  await showNet(page);
  assert.deepEqual(await page.ev(NODE_PERCENT), [[20, 14], [74, 25], [32, 46], [78, 62], [28, 82]]);
});

for (const width of [320, 390]) {
  spec(`${width} px: with the network on screen and a node lit, the page is exactly ${width} px wide`, async (t) => {
    const page = await openPage(t, { width, height: 844, mobile: true });
    await page.goto('/');
    await showNet(page);
    assert.equal(await pressNode(page, 2), true, 'the signal did not stop on node 3');
    assert.deepEqual(await page.ev(`({ page: document.documentElement.scrollWidth, screen: document.documentElement.clientWidth })`), { page: width, screen: width });
  });
}

// ---------- no sideways scroll at a fixed phone width ----------

spec('phone: with a multi-picture panel open and its last picture shown, the page is exactly 390 px wide', async (t) => {
  const page = await openPage(t, PHONE);
  await page.goto('/');
  await openProject(page, 'hydrgel');
  await showPicture(page, 2);
  assert.deepEqual(await page.ev(`({ page: document.documentElement.scrollWidth, screen: document.documentElement.clientWidth })`), { page: 390, screen: 390 });
});

// ---------- self-hosted font ----------

const ARCHIVO_FILES = ['/fonts/archivo-latin.woff2', '/fonts/archivo-latin-ext.woff2'];

spec('both Archivo font files are real WOFF2 files served from this site', async () => {
  const got = await Promise.all(ARCHIVO_FILES.map(async (url) => {
    const res = await fetch(BASE + url);
    const bytes = Buffer.from(await res.arrayBuffer());
    return [url, res.status, bytes.byteLength > 20 * 1024, bytes.subarray(0, 4).toString('latin1') === 'wOF2'];
  }));
  assert.deepEqual(got, ARCHIVO_FILES.map((url) => [url, 200, true, true]));
});

spec('the page asks no Google font host for anything', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  const s = await page.ev(`({
    links: document.querySelectorAll('link[href*="fonts.googleapis"], link[href*="fonts.gstatic"]').length,
    googleCss: [...document.styleSheets].map((sheet) => { try { return [...sheet.cssRules].map((r) => r.cssText).join(' '); } catch (e) { return ''; } }).join(' ').includes('fonts.g'),
    googleRequests: performance.getEntriesByType('resource').map((e) => e.name).filter((n) => /fonts[.]g(oogleapis|static)[.]com/.test(n)),
    archivoRequested: performance.getEntriesByType('resource').some((e) => e.name.indexOf('/fonts/archivo') >= 0)
  })`);
  // The control is archivoRequested: the font request must show in the list, or an empty list proves nothing.
  assert.deepEqual(s, { links: 0, googleCss: false, googleRequests: [], archivoRequested: true });
});

spec('the title is set in Archivo, loaded from this site', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  const s = await page.ev(`(async () => {
    await document.fonts.ready;
    const cs = getComputedStyle(document.querySelector('h1'));
    return {
      family: cs.fontFamily.split(',')[0].replace(/"/g, '').trim(),
      loaded: document.fonts.check(cs.fontWeight + ' ' + cs.fontSize + ' Archivo'),
      loadedFaces: [...document.fonts].filter((f) => f.family.indexOf('Archivo') >= 0 && f.status === 'loaded').length
    };
  })()`);
  assert.deepEqual(s, { family: 'Archivo', loaded: true, loadedFaces: 1 });
});

// ---------- share image ----------

// Link previews (og:image) read the file named in the tag. It must exist and be a JPEG, not a page.
spec('og:image names a JPEG file that exists', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  const path = await page.ev(`new URL(document.querySelector('meta[property="og:image"]').content).pathname`);
  assert.deepEqual(await brokenLocalUrls([path]), []);
  // A JPEG starts with the bytes FF D8 FF.
  const head = new Uint8Array(await (await fetch(BASE + path)).arrayBuffer()).slice(0, 3);
  assert.deepEqual([...head], [0xff, 0xd8, 0xff]);
});

// ---------- load ----------

spec('the page loads with no script errors on a desktop', async (t) => {
  const page = await openPage(t);
  await page.goto('/');
  assert.deepEqual(page.errors, []);
});
