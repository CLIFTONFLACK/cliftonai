// Portfolio behaviour. The page works without this file: every project row is a plain link to the
// project's own site. This script adds the filters, the list/grid switch, the project panel with
// its own #p-<slug> address, the active tab, and the light/dark switch.
(function () {
  'use strict';

  var store = {
    get: function (k) { try { return localStorage.getItem(k); } catch (e) { return null; } },
    set: function (k, v) { try { localStorage.setItem(k, v); } catch (e) { /* private mode */ } }
  };
  var groupsEl = document.getElementById('groups');
  var chipsEl = document.getElementById('chips');
  var sheet = document.getElementById('sheet');
  if (!groupsEl || !chipsEl || !sheet) return;

  var STATUS = { live: 'Live', playable: 'Playable', prototype: 'Prototype', inbuild: 'In build', waitlist: 'Waitlist' };

  // Read the projects from the page itself, so the HTML stays the one source of truth.
  var projects = Array.prototype.map.call(groupsEl.querySelectorAll('li[data-slug]'), function (li) {
    var a = li.querySelector('.row');
    var group = li.closest('.group');
    var note = li.querySelector('.row__note');
    var href = a.getAttribute('href') || '';
    return {
      slug: li.dataset.slug,
      li: li,
      link: a,
      // Any real address, external or on this site (/lab/living-ink). A '#' link means "no site yet".
      url: href && href.charAt(0) !== '#' ? href : '',
      name: li.querySelector('.row__name').textContent,
      kind: li.querySelector('.row__kind').textContent,
      desc: li.querySelector('.row__desc').textContent,
      note: note ? note.textContent : '',
      status: li.dataset.status,
      cat: group.dataset.cat,
      catName: group.querySelector('h2').textContent,
      img: li.querySelector('img').getAttribute('src'),
      group: group
    };
  });
  var bySlug = {};
  projects.forEach(function (p) { bySlug[p.slug] = p; });

  // ---------- filters and view ----------
  var state = { cat: 'all', view: store.get('pf-view') === 'list' ? 'list' : 'grid' };

  function applyFilter() {
    groupsEl.setAttribute('data-filter', state.cat);
    Array.prototype.forEach.call(groupsEl.querySelectorAll('.group'), function (g) {
      g.hidden = !(state.cat === 'all' || g.dataset.cat === state.cat);
    });
    Array.prototype.forEach.call(chipsEl.querySelectorAll('.chip'), function (b) {
      b.setAttribute('aria-pressed', String(b.dataset.cat === state.cat));
    });
  }
  function applyView() {
    Array.prototype.forEach.call(groupsEl.querySelectorAll('.list'), function (l) {
      l.classList.toggle('is-grid', state.view === 'grid');
    });
    document.getElementById('v-list').setAttribute('aria-pressed', String(state.view === 'list'));
    document.getElementById('v-grid').setAttribute('aria-pressed', String(state.view === 'grid'));
  }
  applyFilter();
  applyView();

  chipsEl.addEventListener('click', function (e) {
    var b = e.target.closest('.chip');
    if (!b) return;
    state.cat = b.dataset.cat;
    applyFilter();
    if (b.scrollIntoView) b.scrollIntoView({ block: 'nearest', inline: 'center' });
    // When the filter bar is stuck to the top, bring the first visible group up under it.
    var bar = document.getElementById('filters');
    if (getComputedStyle(bar).position === 'sticky' && bar.getBoundingClientRect().top <= 1) {
      window.scrollTo(0, groupsEl.getBoundingClientRect().top + window.pageYOffset - bar.offsetHeight - 4);
    }
  });
  ['list', 'grid'].forEach(function (v) {
    document.getElementById('v-' + v).addEventListener('click', function () {
      state.view = v;
      store.set('pf-view', v);
      applyView();
    });
  });

  // ---------- project panel ----------
  var current = null;
  var openedHere = false; // true when this page pushed the #p- entry, so Back is safe to use on close
  var $ = function (id) { return document.getElementById(id); };

  function visible() {
    return projects.filter(function (p) { return !p.group.hidden; });
  }
  function domain(url) {
    if (!url) return 'Not public yet';
    try {
      var u = new URL(url, location.href);
      return (u.hostname.replace(/^www[.]/, '') + u.pathname).replace(/[/]$/, '');
    } catch (e) { return url; }
  }
  function fill(p) {
    current = p;
    var order = visible();
    var i = order.indexOf(p);
    if (i < 0) { order = projects; i = order.indexOf(p); } // opened from a link while filtered out
    $('s-count').textContent = (i + 1) + ' of ' + order.length + ' · ' + p.catName;
    var img = $('s-img');
    img.src = p.img;
    img.alt = p.name + ' home page';
    img.parentNode.style.setProperty('--c', p.li.style.getPropertyValue('--c'));
    $('s-name').textContent = p.name;
    $('s-kind').textContent = p.kind;
    var st = $('s-status');
    st.textContent = STATUS[p.status] || p.status;
    st.setAttribute('data-s', p.status);
    $('s-cat').textContent = p.catName;
    $('s-domain').textContent = domain(p.url);
    $('s-desc').textContent = p.desc;
    $('s-note').textContent = p.note;
    $('s-note').hidden = !p.note;
    var open = $('s-open');
    var label = $('s-open-label');
    if (p.url) {
      open.href = p.url;
      open.removeAttribute('aria-disabled');
      open.removeAttribute('tabindex');
      label.textContent = 'Open ' + p.name;
    } else {
      open.removeAttribute('href');
      open.setAttribute('aria-disabled', 'true');
      open.setAttribute('tabindex', '-1');
      label.textContent = 'Coming soon';
    }
    $('s-prev').disabled = i <= 0;
    $('s-next').disabled = i >= order.length - 1;
    // A disabled button drops focus to <body>, where the arrow keys stop working: move it on.
    var f = document.activeElement;
    if (f && f.disabled && (f.id === 's-prev' || f.id === 's-next')) $(f.id === 's-prev' ? 's-next' : 's-prev').focus();
    $('s-body').scrollTop = 0;
  }
  function show(slug) {
    var p = bySlug[slug];
    if (!p) return false;
    fill(p);
    if (!sheet.open) {
      if (typeof sheet.showModal === 'function') sheet.showModal();
      else sheet.setAttribute('open', '');
    }
    return true;
  }
  function hide() {
    if (!sheet.open) return;
    if (typeof sheet.close === 'function') sheet.close();
    else sheet.removeAttribute('open');
    if (current && current.link) current.link.focus({ preventScroll: true });
  }
  function closeSheet() {
    var wasHere = openedHere;
    openedHere = false;
    hide();
    if (/^#p-/.test(location.hash)) {
      if (wasHere) history.back();
      else history.replaceState(null, '', location.pathname + location.search);
    }
  }
  function step(d) {
    var order = visible();
    if (order.indexOf(current) < 0) order = projects;
    var next = order[order.indexOf(current) + d];
    if (!next) return;
    history.replaceState(null, '', '#p-' + next.slug);
    fill(next);
  }

  groupsEl.addEventListener('click', function (e) {
    var a = e.target.closest('.row');
    if (!a) return;
    // Ctrl/Cmd/Shift-click or middle-click keeps the browser's own "open site in new tab" behaviour.
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    var slug = a.closest('li').dataset.slug;
    if (location.hash === '#p-' + slug) { show(slug); return; }
    openedHere = true;
    location.hash = 'p-' + slug; // the hashchange handler opens the panel
  });
  // The pictures in the hero are a mouse shortcut to the same panels.
  var strip = $('strip');
  if (strip) strip.addEventListener('click', function (e) {
    var slug = e.target.getAttribute('data-open');
    if (bySlug[slug]) bySlug[slug].link.click();
  });
  $('s-close').addEventListener('click', closeSheet);
  sheet.addEventListener('cancel', function (e) { e.preventDefault(); closeSheet(); });
  // Close on the backdrop only when the press also started there: a text selection that ends
  // over the backdrop must not close the panel.
  var pressedOnBackdrop = false;
  sheet.addEventListener('pointerdown', function (e) { pressedOnBackdrop = e.target === sheet; });
  sheet.addEventListener('click', function (e) {
    if (e.target === sheet && pressedOnBackdrop) closeSheet();
    pressedOnBackdrop = false;
  });
  $('s-prev').addEventListener('click', function () { step(-1); });
  $('s-next').addEventListener('click', function () { step(1); });
  sheet.addEventListener('keydown', function (e) {
    if (e.key === 'ArrowLeft') step(-1);
    else if (e.key === 'ArrowRight') step(1);
  });
  var startX = null, startY = null;
  $('s-body').addEventListener('touchstart', function (e) {
    startX = e.touches[0].clientX; startY = e.touches[0].clientY;
  }, { passive: true });
  $('s-body').addEventListener('touchend', function (e) {
    if (startX === null) return;
    var dx = e.changedTouches[0].clientX - startX, dy = e.changedTouches[0].clientY - startY;
    startX = startY = null;
    if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5) step(dx < 0 ? 1 : -1);
  });

  function route() {
    var m = /^#p-([a-z0-9-]+)$/.exec(location.hash);
    if (!(m && show(m[1]))) { openedHere = false; hide(); }
  }
  window.addEventListener('hashchange', route);
  route();

  // ---------- stuck filter bar and current tab ----------
  var bar = document.getElementById('filters');
  var navLinks = document.querySelectorAll('[data-nav]');
  var ticking = false;
  function onScroll() {
    ticking = false;
    var y = window.pageYOffset;
    var barTop = bar.getBoundingClientRect().top;
    bar.classList.toggle('stuck', y > 200 && barTop <= 1);
    // Hide the filters once About reaches them.
    var about = document.getElementById('about');
    var sticky = getComputedStyle(bar).position === 'sticky';
    bar.classList.toggle('away', sticky && !!about && about.getBoundingClientRect().top < bar.offsetHeight + 8);
    var mark = y + window.innerHeight * 0.4, cur = 'work';
    ['about', 'contact'].forEach(function (id) {
      var el = document.getElementById(id);
      if (el && el.getBoundingClientRect().top + y < mark) cur = id;
    });
    if (window.innerHeight + y >= document.documentElement.scrollHeight - 4) cur = 'contact';
    Array.prototype.forEach.call(navLinks, function (a) { a.setAttribute('aria-current', String(a.dataset.nav === cur)); });
  }
  window.addEventListener('scroll', function () {
    if (!ticking) { ticking = true; requestAnimationFrame(onScroll); }
  }, { passive: true });
  onScroll();

  // ---------- light / dark switch (the saved choice is applied early, in the page head) ----------
  var root = document.documentElement;
  var themeBtn = document.getElementById('theme');
  // The theme-color tags pick a colour from the system setting only. Once the visitor has
  // chosen a theme, write that theme's colour into both, so the browser bar matches the page.
  var themeMetas = document.querySelectorAll('meta[name="theme-color"]');
  var THEME_BAR = { light: '#FFFFFF', dark: '#0B0E17' };
  function syncThemeBar() {
    var c = THEME_BAR[root.getAttribute('data-theme')];
    if (c) Array.prototype.forEach.call(themeMetas, function (m) { m.setAttribute('content', c); });
  }
  syncThemeBar();
  if (themeBtn) themeBtn.addEventListener('click', function () {
    var set = root.getAttribute('data-theme');
    var dark = set ? set === 'dark' : window.matchMedia('(prefers-color-scheme: dark)').matches;
    var next = dark ? 'light' : 'dark';
    root.setAttribute('data-theme', next);
    store.set('pf-theme', next);
    syncThemeBar();
  });
})();
