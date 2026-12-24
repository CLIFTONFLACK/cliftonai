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
      // Extra pictures are /img/<name>-2.webp, -3.webp and so on. data-shots is how many there are.
      shots: Math.max(0, Math.min(4, parseInt(li.dataset.shots, 10) || 0)),
      points: Array.prototype.map.call(li.querySelectorAll('.row__points li'), function (x) { return x.textContent; }),
      stack: (li.dataset.stack || '').split(',').map(function (s) { return s.trim(); }).filter(Boolean),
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
    // Scrolled down the list: bring the first visible group back up, under the bar on a phone
    // and level with the filter column on a desktop.
    var bar = document.getElementById('filters');
    var space = window.matchMedia('(min-width: 960px)').matches ? 24 : bar.offsetHeight + 4;
    var top = groupsEl.getBoundingClientRect().top;
    if (top < space) window.scrollTo(0, top + window.pageYOffset - space);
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
  // ---------- panel: picture gallery, key points, tags ----------
  var strip = $('s-strip'), dots = $('s-dots'), galPrev = $('g-prev'), galNext = $('g-next');
  var slideCount = 1;

  function slideIndex() {
    var w = strip.clientWidth;
    return w ? Math.max(0, Math.min(slideCount - 1, Math.round(strip.scrollLeft / w))) : 0;
  }
  // The picture the gallery shows, or moves to. A button press steps from this number, not from
  // the scroll position, so two quick presses move two pictures while the first move still runs.
  var slideAt = 0, moving = false, settleTimer = null;
  function usable(el) { return !!el && !el.disabled && !el.hidden && sheet.contains(el); }
  function markSlide() {
    var i = slideAt;
    var f = document.activeElement;
    Array.prototype.forEach.call(dots.children, function (d, n) { d.setAttribute('aria-current', String(n === i)); });
    galPrev.disabled = i <= 0;
    galNext.disabled = i >= slideCount - 1;
    // A disabled button drops focus to <body>, where the arrow keys stop working: move it on.
    if ((f === galPrev || f === galNext) && f.disabled) {
      var other = f === galPrev ? galNext : galPrev;
      (usable(other) ? other : $('s-close')).focus();
    }
  }
  function onStripScroll() {
    if (!moving) { slideAt = slideIndex(); markSlide(); }
    clearTimeout(settleTimer);
    settleTimer = setTimeout(function () { moving = false; slideAt = slideIndex(); markSlide(); }, 150);
  }
  function jumpToFirst() {
    clearTimeout(settleTimer);
    moving = false;
    slideAt = 0;
    // No animation here: the panel must open on the first picture.
    try { strip.scrollTo({ left: 0, behavior: 'instant' }); } catch (e) { strip.scrollLeft = 0; }
    strip.scrollLeft = 0;
    markSlide();
  }
  function goSlide(i) {
    slideAt = Math.max(0, Math.min(slideCount - 1, i));
    moving = true;
    markSlide();
    // Each picture is exactly one strip wide (no gap), so picture i starts at i widths.
    var to = slideAt * strip.clientWidth;
    if (strip.scrollTo) strip.scrollTo({ left: to, behavior: 'smooth' });
    else strip.scrollLeft = to;
    // If the strip is already there, no scroll event comes: release the lock by timer too.
    clearTimeout(settleTimer);
    settleTimer = setTimeout(function () { moving = false; slideAt = slideIndex(); markSlide(); }, 700);
  }
  function fillGallery(p) {
    // Focus on a gallery control that is about to go must not fall to <body>.
    var hadFocus = $('s-gal').contains(document.activeElement);
    while (strip.children.length > 1) strip.removeChild(strip.lastChild);
    dots.textContent = '';
    slideCount = 1 + p.shots;
    for (var n = 2; n <= slideCount; n++) {
      var box = document.createElement('div');
      box.className = 'sheet__img';
      var pic = document.createElement('img');
      pic.src = p.img.replace(/[.]webp$/, '-' + n + '.webp');
      pic.alt = p.name + ', picture ' + n;
      pic.width = 960; pic.height = 600; pic.loading = 'lazy';
      box.appendChild(pic);
      strip.appendChild(box);
    }
    var many = slideCount > 1;
    for (var d = 0; many && d < slideCount; d++) {
      var dot = document.createElement('button');
      dot.type = 'button';
      dot.setAttribute('aria-label', 'Picture ' + (d + 1) + ' of ' + slideCount);
      dot.dataset.i = d;
      dots.appendChild(dot);
    }
    dots.hidden = galPrev.hidden = galNext.hidden = !many;
    jumpToFirst();
    if (hadFocus && !usable(document.activeElement)) (usable(galNext) ? galNext : $('s-close')).focus();
  }
  function fillList(ul, wrap, items) {
    ul.textContent = '';
    items.forEach(function (t) {
      var li = document.createElement('li');
      li.textContent = t;
      ul.appendChild(li);
    });
    wrap.hidden = !items.length;
  }
  strip.addEventListener('scroll', onStripScroll, { passive: true });
  galPrev.addEventListener('click', function () { goSlide(slideAt - 1); });
  galNext.addEventListener('click', function () { goSlide(slideAt + 1); });
  dots.addEventListener('click', function (e) {
    var b = e.target.closest('button');
    if (b) goSlide(Number(b.dataset.i));
  });
  // A swipe on a gallery with more than one picture moves the pictures. It must not also
  // move to the next project, which is what a swipe on the rest of the panel does.
  ['touchstart', 'touchend'].forEach(function (type) {
    strip.addEventListener(type, function (e) { if (slideCount > 1) e.stopPropagation(); }, { passive: true });
  });

  function fill(p) {
    current = p;
    var order = visible();
    var i = order.indexOf(p);
    if (i < 0) { order = projects; i = order.indexOf(p); } // opened from a link while filtered out
    $('s-count').textContent = (i + 1) + ' of ' + order.length + ' · ' + p.catName;
    var img = $('s-img');
    img.src = p.img;
    img.alt = p.name + ' home page';
    $('s-gal').style.setProperty('--c', getComputedStyle(p.group).getPropertyValue('--c'));
    fillGallery(p);
    fillList($('s-points'), $('s-points-wrap'), p.points);
    fillList($('s-stack'), $('s-stack-wrap'), p.stack);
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
      // A closed dialog has no layout, so the reset in fill() did nothing and the browser can
      // bring back the old scroll position. Reset again now that the strip has a size.
      jumpToFirst();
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
  $('s-close').addEventListener('click', closeSheet);
  // Escape and a press on the backdrop close a panel. The press must also start on the backdrop:
  // a text selection that ends there must not close the panel.
  function closeOnLeave(dialog, close) {
    var pressedOnBackdrop = false;
    dialog.addEventListener('cancel', function (e) { e.preventDefault(); close(); });
    dialog.addEventListener('pointerdown', function (e) { pressedOnBackdrop = e.target === dialog; });
    dialog.addEventListener('click', function (e) {
      if (e.target === dialog && pressedOnBackdrop) close();
      pressedOnBackdrop = false;
    });
  }
  closeOnLeave(sheet, closeSheet);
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

  // ---------- "Before AI" panel: every past role, opened at the one that was pressed ----------
  // It works like the project panel: its own address (#before-<role>), so Back closes it.
  var past = $('past');
  var pastRow = null;
  function showPast(slug) {
    var entry = $('was-' + slug);
    var li = document.querySelector('.past li[data-past="' + slug + '"]');
    if (!past || !entry || !li) return false;
    pastRow = li.querySelector('.past__open');
    Array.prototype.forEach.call(past.querySelectorAll('.was'), function (w) { w.classList.toggle('is-here', w === entry); });
    if (!past.open) {
      if (typeof past.showModal === 'function') past.showModal();
      else past.setAttribute('open', '');
    }
    // The first role opens with the title of the panel in view.
    if (li.previousElementSibling) entry.scrollIntoView({ block: 'start' });
    else $('past-body').scrollTop = 0;
    return true;
  }
  function hidePast() {
    if (!past || !past.open) return;
    if (typeof past.close === 'function') past.close();
    else past.removeAttribute('open');
    if (pastRow) pastRow.focus({ preventScroll: true });
  }
  function closePast() {
    var wasHere = openedHere;
    openedHere = false;
    hidePast();
    if (wasHere) history.back();
    else history.replaceState(null, '', location.pathname + location.search);
  }
  if (past) {
    // The rows are disabled in the HTML, because they do nothing without this script.
    Array.prototype.forEach.call(document.querySelectorAll('.past__open'), function (b) {
      b.disabled = false;
      b.addEventListener('click', function () {
        openedHere = true;
        location.hash = 'before-' + b.closest('li').dataset.past; // the hashchange handler opens the panel
      });
    });
    $('past-close').addEventListener('click', closePast);
    closeOnLeave(past, closePast);
  }

  function route() {
    var m = /^#p-([a-z0-9-]+)$/.exec(location.hash);
    var b = /^#before-([a-z]+)$/.exec(location.hash);
    // Close the panel that does not match first: two open panels would lie on top of each other.
    if (!m) hide();
    if (!b) hidePast();
    if ((m && show(m[1])) || (b && showPast(b[1]))) return;
    openedHere = false;
    hide();
    hidePast();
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
  function queueScroll() {
    if (!ticking) { ticking = true; requestAnimationFrame(onScroll); }
  }
  window.addEventListener('scroll', queueScroll, { passive: true });
  window.addEventListener('resize', queueScroll);
  onScroll();

  // ---------- "How I think about AI" animation ----------
  // The video has no source in the HTML, so nothing loads without this script or when the visitor
  // asks for less motion: the poster and the text list show then. A phone gets the tall cut.
  // The video plays only while it is on screen.
  var net = document.getElementById('net');
  var calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  var narrow = window.matchMedia('(max-width: 599px)');
  var cut = narrow.matches ? '/img/think-tall' : '/img/think';
  if (net) net.poster = cut + '.webp';
  if (net && !calm && 'IntersectionObserver' in window) {
    var loaded = false, onScreen = false;
    var think = net.closest('.think');
    var netFile = function () { return cut + (net.canPlayType('video/webm; codecs="vp9"') ? '.webm' : '.mp4'); };
    var netPlay = function () {
      var playing = net.play();
      if (playing && playing.catch) playing.catch(function () { /* autoplay refused: the poster stays */ });
    };
    // The text list hides once the video has really started, and it stays hidden after that (a
    // pause off screen must not move the page). A video that fails leaves the list in view.
    // If the visitor has already reached the list, it stays: text must not go away mid-read.
    net.addEventListener('playing', function () {
      var list = think && think.querySelector('.ways');
      if (list && list.getBoundingClientRect().top < window.innerHeight) return;
      if (think) think.classList.add('is-playing');
    }, { once: true });
    new IntersectionObserver(function (entries) {
      // Several entries can arrive together after a fast scroll: the last one is the current state.
      onScreen = entries[entries.length - 1].isIntersecting;
      if (onScreen) {
        if (!loaded) { loaded = true; net.src = netFile(); }
        netPlay();
      } else if (loaded) {
        net.pause();
      }
    }, { rootMargin: '200px 0px' }).observe(net);
    // The frame changes shape at 600 px (a phone turned on its side, a window made narrow).
    // Change to the cut that fits it, or the rule titles are cropped out of the picture.
    // ---------- the nodes: a press on one moves the video to its rule ----------
    // Each rule has 4 seconds of the video (SLOT in motion/src/Composition.tsx). A press on the
    // node that is lit already moves on to the next one.
    var RULE_SECONDS = 4;
    var hubs = document.getElementById('hubs');
    var hubList = hubs ? Array.prototype.slice.call(hubs.querySelectorAll('.hub')) : [];
    var hubNow = function () { return Math.floor(net.currentTime / RULE_SECONDS) % hubList.length; };
    var markHub = function () {
      var now = hubNow();
      hubList.forEach(function (b, i) {
        b.setAttribute('aria-current', String(i === now));
        b.classList.toggle('is-next', i === (now + 1) % hubList.length);
      });
    };
    if (hubList.length) {
      net.addEventListener('playing', function () {
        hubs.hidden = false;
        think.classList.add('has-hubs');
        markHub();
      }, { once: true });
      net.addEventListener('timeupdate', markHub);
      hubs.addEventListener('click', function (e) {
        var i = hubList.indexOf(e.target.closest('.hub'));
        if (i < 0) return;
        if (i === hubNow()) i = (i + 1) % hubList.length;
        net.currentTime = i * RULE_SECONDS + 0.2; // a little into the rule, where its title is fading in
        markHub();
        netPlay();
      });
    }
    var onCut = function () {
      cut = narrow.matches ? '/img/think-tall' : '/img/think';
      net.poster = cut + '.webp';
      if (!loaded) return;
      net.src = netFile();
      if (onScreen) netPlay();
    };
    if (narrow.addEventListener) narrow.addEventListener('change', onCut);
    else if (narrow.addListener) narrow.addListener(onCut);
  }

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
