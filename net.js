// "How I think about AI": a network drawn live, with five main nodes. A signal moves from node to
// node. The title and text of a rule show only while its node is lit.
// All movement comes from one number, `pos`: 0 is node 1, 1 is node 2, 5 is node 1 again, and so on.
// A press on a node never sets `pos`. It sets a new `dest` and a higher top speed, so the signal
// runs through the nodes between and speeds up on the way.
// It plays by itself while at least half of the picture is on screen, until the visitor presses Pause.
// With less motion asked for, it starts paused.
// Without this script, the section is a plain list of the five rules.
(function () {
  'use strict';

  var think = document.querySelector('.think');
  var figure = document.getElementById('net');
  var canvas = figure && figure.querySelector('canvas');
  var ctx = canvas && canvas.getContext && canvas.getContext('2d');
  if (!ctx || !('IntersectionObserver' in window) || !('ResizeObserver' in window)) return;

  var hubs = Array.prototype.slice.call(figure.querySelectorAll('.hub'));
  var ways = Array.prototype.slice.call(think.querySelectorAll('.ways li'));
  var COUNT = hubs.length;
  var button = document.getElementById('net-play');
  var calm = window.matchMedia('(prefers-reduced-motion: reduce)');
  var narrow = window.matchMedia('(max-width: 599px)');

  var LINE = '126, 164, 255';
  var HOT = '92, 225, 255';
  var READ = 7; // seconds on a node before the signal moves on by itself
  // Top speed and acceleration, in nodes for each second.
  var WALK = { top: 1.1, gain: 2.5 };
  var RUN = { top: 5.5, gain: 9 };

  // ---------- the signal ----------
  var playing = !calm.matches;
  // Before the first play, the signal is on node 5 and about to leave for node 1. So the first thing that a
  // visitor sees is the signal on its way, and the first text is rule 1.
  var begun = !playing;
  var pos = playing ? COUNT - 1 : 0, dest = playing ? COUNT : 0;
  var speed = 0, wait = READ, gait = WALK;
  // True until the signal sets off, and again once the network has left the screen. Without it, a small
  // scroll near the half-way line would send the signal off while its text is being read.
  var fresh = true;

  function moving() { return pos < dest; }
  function onNode() { return ((Math.floor(pos + 0.001) % COUNT) + COUNT) % COUNT; }

  function goTo(i) {
    // A press on the node that the signal is on means "move on": the next node is the one to go to.
    if (i === pos % COUNT) i = (i + 1) % COUNT;
    // The first stop at node i from here on. It is always ahead, so the signal always moves.
    var from = Math.floor(pos) + 1;
    dest = from + (((i - from) % COUNT) + COUNT) % COUNT;
    gait = RUN;
    begun = true;
    fresh = false;
    mark();
  }
  function arrive() {
    pos = dest = dest % COUNT;
    speed = 0;
    wait = READ;
    gait = WALK;
  }
  // Off to the next node now, with no reading time first.
  function setOff() {
    begun = true;
    fresh = false;
    if (!moving()) dest = pos + 1;
    mark();
  }
  function step(dt) {
    if (!begun) return;
    if (moving()) {
      var left = dest - pos;
      // Speed up to the top speed, then slow down in time to stop on the node.
      speed = Math.min(speed + gait.gain * dt, gait.top, Math.sqrt(2 * gait.gain * left) + 0.15);
      pos += speed * dt;
      if (dest - pos < 0.004) arrive();
    } else if (playing && inView) {
      wait -= dt;
      if (wait <= 0) dest = pos + 1;
    }
  }

  // The page shows the state: the node reached last, the node that comes next, and the text of the lit node.
  function mark() {
    var now = onNode(), rest = !moving();
    hubs.forEach(function (b, i) {
      b.setAttribute('aria-current', String(i === now));
      b.classList.toggle('is-next', rest && i === (now + 1) % COUNT);
    });
    ways.forEach(function (li, i) { li.classList.toggle('is-lit', rest && i === now); });
  }

  // ---------- the network ----------
  var W = 0, H = 0, nodes = [], edges = [], spots = [], links = [];
  var glow = hubs.map(function (b, i) { return i === 0 ? 1 : 0; });
  var clock = 0; // the drift and the small pulses; it runs faster while the signal runs

  // The same picture on every visit: a small random number generator with a fixed start.
  function seeded(a) {
    return function () {
      a = (a + 0x6D2B79F5) | 0;
      var t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  function build() {
    var rnd = seeded(narrow.matches ? 11 : 7);
    var cols = narrow.matches ? 8 : 13, rows = narrow.matches ? 8 : 7;
    nodes = []; edges = [];
    // A grid with each point moved a little: even cover, with no clumps.
    for (var r = 0; r < rows; r++) {
      for (var c = 0; c < cols; c++) {
        nodes.push({
          bx: (c + 0.5 + (rnd() - 0.5) * 0.8) / cols, by: (r + 0.5 + (rnd() - 0.5) * 0.8) / rows,
          ax: 0.006 + rnd() * 0.01, ay: 0.006 + rnd() * 0.01, fx: 0.25 + rnd() * 0.35, fy: 0.25 + rnd() * 0.35,
          px: rnd() * 6.28, py: rnd() * 6.28, r: 1.1 + rnd() * 1.3, x: 0, y: 0
        });
      }
    }
    // The places are in the HTML, on the buttons, so a button and its node can never be apart.
    spots = hubs.map(function (b) {
      return { x: (b.offsetLeft + b.offsetWidth / 2) / W, y: (b.offsetTop + b.offsetHeight / 2) / H };
    });
    function nearest(x, y, n, skip) {
      return nodes.map(function (m, j) { return { j: j, d: j === skip ? Infinity : Math.hypot((x - m.bx) * W, (y - m.by) * H) }; })
        .sort(function (a, b) { return a.d - b.d; }).slice(0, n).map(function (m) { return m.j; });
    }
    var seen = {};
    nodes.forEach(function (n, i) {
      nearest(n.bx, n.by, 3, i).forEach(function (j) {
        var key = Math.min(i, j) + '-' + Math.max(i, j);
        if (seen[key]) return;
        seen[key] = true;
        edges.push({ a: i, b: j, pulse: rnd() < 0.45, rate: 0.12 + rnd() * 0.14, phase: rnd() });
      });
    });
    links = spots.map(function (s) { return nearest(s.x, s.y, 5, -1); });
  }

  function line(x1, y1, x2, y2, colour, width) {
    ctx.strokeStyle = colour; ctx.lineWidth = width;
    ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
  }
  function dot(x, y, r, colour) {
    ctx.fillStyle = colour;
    ctx.beginPath(); ctx.arc(x, y, r, 0, 6.2832); ctx.fill();
  }
  function halo(x, y, r, strength) {
    if (strength <= 0.01) return;
    var g = ctx.createRadialGradient(x, y, 0, x, y, r);
    g.addColorStop(0, 'rgba(' + HOT + ', ' + 0.85 * strength + ')');
    g.addColorStop(0.35, 'rgba(' + HOT + ', ' + 0.26 * strength + ')');
    g.addColorStop(1, 'rgba(' + HOT + ', 0)');
    dot(x, y, r, g);
  }

  function draw(dt) {
    var rest = !moving(), now = onNode();
    var hub = spots.map(function (s) { return { x: s.x * W, y: s.y * H }; });
    // A node lights fully when the signal stops on it, and flashes when the signal runs through it.
    hub.forEach(function (h, i) {
      var gap = Math.abs(((pos - i + COUNT * 1.5) % COUNT) - COUNT / 2);
      var want = rest ? (i === now ? 1 : 0) : Math.max(0, 1 - gap * 3) * 0.7;
      glow[i] += (want - glow[i]) * (dt ? 1 - Math.exp(-dt / 0.09) : 1);
    });
    var reach = Math.min(W, H) * 0.5;
    function heat(x, y) {
      var sum = 0;
      for (var i = 0; i < COUNT; i++) if (glow[i] > 0.01) sum += glow[i] * Math.max(0, 1 - Math.hypot(x - hub[i].x, y - hub[i].y) / reach);
      return Math.min(1, sum);
    }

    ctx.clearRect(0, 0, W, H);
    nodes.forEach(function (n) {
      n.x = (n.bx + n.ax * Math.sin(clock * n.fx + n.px)) * W;
      n.y = (n.by + n.ay * Math.sin(clock * n.fy + n.py)) * H;
    });
    edges.forEach(function (e) {
      var a = nodes[e.a], b = nodes[e.b], h = heat((a.x + b.x) / 2, (a.y + b.y) / 2);
      line(a.x, a.y, b.x, b.y, 'rgba(' + LINE + ', ' + (0.2 + 0.45 * h) + ')', 0.7 + 0.5 * h);
      if (!e.pulse) return;
      var p = (clock * e.rate + e.phase) % 1;
      dot(a.x + (b.x - a.x) * p, a.y + (b.y - a.y) * p, 1.2 + h, 'rgba(' + HOT + ', ' + Math.sin(Math.PI * p) * (0.45 + 0.5 * h) + ')');
    });
    nodes.forEach(function (n) {
      var h = heat(n.x, n.y);
      dot(n.x, n.y, n.r * (1 + 0.5 * h), 'rgba(' + (h > 0.5 ? HOT : LINE) + ', ' + (0.42 + 0.5 * h) + ')');
    });

    // The road between the main nodes, and the signal on it.
    ctx.setLineDash([1, 5]);
    hub.forEach(function (h, i) {
      var n = hub[(i + 1) % COUNT];
      line(h.x, h.y, n.x, n.y, 'rgba(' + HOT + ', ' + (0.16 + 0.35 * Math.max(glow[i], glow[(i + 1) % COUNT])) + ')', 1.2);
    });
    ctx.setLineDash([]);

    hub.forEach(function (h, i) {
      var g = glow[i];
      links[i].forEach(function (j) { line(h.x, h.y, nodes[j].x, nodes[j].y, 'rgba(' + HOT + ', ' + (0.14 + 0.55 * g) + ')', 0.8 + 0.8 * g); });
      halo(h.x, h.y, 22 + 50 * g, 0.3 + 0.7 * g);
      dot(h.x, h.y, 11 + 3 * g, '#05070F');
      ctx.strokeStyle = 'rgba(' + HOT + ', ' + (0.5 + 0.5 * g) + ')'; ctx.lineWidth = 1.6;
      ctx.beginPath(); ctx.arc(h.x, h.y, 11 + 3 * g, 0, 6.2832); ctx.stroke();
      dot(h.x, h.y, 3.5 + 3 * g, 'rgba(255, 255, 255, ' + (0.55 + 0.45 * g) + ')');
      // A thin line from the lit node down to its text.
      if (rest && i === now && g > 0.5) line(h.x, h.y + 18, h.x, H, 'rgba(' + HOT + ', ' + (g - 0.5) + ')', 1.2);
    });
    if (!rest) {
      // The same rounding as in onNode(), or the signal could show one node too far for a frame.
      var part = Math.max(0, pos - Math.floor(pos + 0.001)), a = hub[now], b = hub[(now + 1) % COUNT];
      var x = a.x + (b.x - a.x) * part, y = a.y + (b.y - a.y) * part;
      // A tail that grows with the speed.
      var back = Math.max(0, part - Math.min(0.45, speed * 0.09));
      var tail = ctx.createLinearGradient(a.x + (b.x - a.x) * back, a.y + (b.y - a.y) * back, x, y);
      tail.addColorStop(0, 'rgba(' + HOT + ', 0)'); tail.addColorStop(1, 'rgba(' + HOT + ', .95)');
      if (part > back) line(a.x + (b.x - a.x) * back, a.y + (b.y - a.y) * back, x, y, tail, 3);
      halo(x, y, 24, 1);
      dot(x, y, 4, '#FFFFFF');
    }
  }

  // ---------- running ----------
  var frame = 0, last = 0, onScreen = false, inView = false;
  function tick(t) {
    // A long gap (a hidden tab, a slow phone) must not make the signal leap.
    var dt = last ? Math.min(0.05, (t - last) / 1000) : 0;
    last = t;
    var wasRest = !moving(), wasOn = onNode();
    step(dt);
    if (wasRest !== !moving() || wasOn !== onNode()) mark();
    clock += dt * (1 + 2.5 * speed);
    draw(dt);
    // After Pause, a signal on its way still goes to its node, so there is always a text to read. Then all stops.
    var done = !playing && !moving() && glow[onNode()] > 0.99;
    frame = done ? 0 : requestAnimationFrame(tick);
  }
  // With less motion asked for, and until the visitor presses Play, there is one still picture for each press and no loop.
  function run() {
    cancelAnimationFrame(frame);
    frame = 0; last = 0;
    if (!W) return;
    if (calm.matches && !playing) { if (moving()) { arrive(); mark(); } draw(0); }
    else if (onScreen) frame = requestAnimationFrame(tick);
  }
  function play(on) {
    playing = on;
    figure.classList.toggle('is-paused', !on);
    button.setAttribute('aria-label', on ? 'Pause the animation' : 'Play the animation');
  }
  function fit() {
    var w = figure.clientWidth, h = figure.clientHeight;
    if (!w || !h) return;
    var sharp = Math.min(2, window.devicePixelRatio || 1);
    W = w; H = h;
    canvas.width = Math.round(w * sharp); canvas.height = Math.round(h * sharp);
    ctx.setTransform(sharp, 0, 0, sharp, 0, 0);
    build();
    draw(0);
  }

  think.classList.add('is-live');
  play(playing);
  mark();
  fit();
  new ResizeObserver(fit).observe(figure);
  new IntersectionObserver(function (entries) {
    // Several entries can arrive together after a fast scroll: the last one is the current state.
    var now = entries[entries.length - 1];
    onScreen = now.isIntersecting;
    inView = now.intersectionRatio >= 0.5;
    if (!onScreen) fresh = true;
    // Each time the network scrolls into view, the signal sets off at once.
    if (inView && fresh && playing) setOff();
    run();
  }, { threshold: [0, 0.5] }).observe(figure);
  if (calm.addEventListener) calm.addEventListener('change', function () {
    // Less motion means Pause. The other way round, the visitor decides with the button.
    if (calm.matches) play(false);
    run();
  });
  button.addEventListener('click', function () {
    play(!playing);
    begun = true; // a press on Pause before the first play still brings the signal to node 1 and its text
    if (playing) setOff();
    run();
  });
  figure.addEventListener('click', function (e) {
    var i = hubs.indexOf(e.target.closest('.hub'));
    if (i < 0) return;
    goTo(i);
    if (!frame) run();
  });
})();
