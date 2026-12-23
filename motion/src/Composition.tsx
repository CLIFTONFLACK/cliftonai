import React from "react";
import {
  AbsoluteFill,
  Composition,
  Easing,
  interpolate,
  random,
  useCurrentFrame,
  useVideoConfig,
} from "remotion";
import { loadFont } from "@remotion/google-fonts/Archivo";

// "How I think about AI" for cliftonai.co: a neural network where five hub nodes light up in turn,
// each with one rule. The whole picture is periodic over the duration, so the video loops with no jump:
// every drift and every pulse makes a whole number of cycles, and each rule fades in and out inside its own slot.

const { fontFamily } = loadFont("normal", { weights: ["500", "700"], subsets: ["latin"] });

const FPS = 30;
const SLOT = 4 * FPS; // frames for one rule
const FADE = 18; // frames to fade a rule in or out
const RULES = [
  "Build first. Decide second.",
  "Measure what matters.",
  "Automate the work. Keep the judgement.",
  "Give people their time back.",
  "Own what gives you an advantage.",
];
const DURATION = RULES.length * SLOT;

const BG = "#05070F";
const LINE = "126, 164, 255";
const HOT = "92, 225, 255";

type Pt = { x: number; y: number };
type Layout = {
  cols: number;
  rows: number;
  hubs: Pt[]; // 0..1 of the frame
  caption: { x: number; y: number; width: number; size: number };
};

const WIDE: Layout = {
  cols: 13,
  rows: 7,
  hubs: [
    { x: 0.16, y: 0.34 },
    { x: 0.4, y: 0.17 },
    { x: 0.66, y: 0.3 },
    { x: 0.52, y: 0.56 },
    { x: 0.84, y: 0.6 },
  ],
  caption: { x: 0.06, y: 0.7, width: 0.5, size: 68 },
};
const TALL: Layout = {
  cols: 8,
  rows: 11,
  hubs: [
    { x: 0.22, y: 0.13 },
    { x: 0.72, y: 0.2 },
    { x: 0.34, y: 0.35 },
    { x: 0.78, y: 0.46 },
    { x: 0.3, y: 0.58 },
  ],
  caption: { x: 0.08, y: 0.71, width: 0.84, size: 74 },
};

type Node = { base: Pt; ax: number; ay: number; kx: number; ky: number; px: number; py: number; r: number; tw: number };
type Edge = { a: number; b: number; cycles: number; phase: number; pulse: boolean };

// A jittered grid gives even cover with no clumps. The seed strings make it the same on every render.
const buildNodes = (l: Layout, key: string): Node[] => {
  const out: Node[] = [];
  for (let r = 0; r < l.rows; r++) {
    for (let c = 0; c < l.cols; c++) {
      const id = `${key}-${r}-${c}`;
      out.push({
        base: {
          x: (c + 0.5 + (random(`x${id}`) - 0.5) * 0.8) / l.cols,
          y: (r + 0.5 + (random(`y${id}`) - 0.5) * 0.8) / l.rows,
        },
        ax: 0.006 + random(`ax${id}`) * 0.01,
        ay: 0.006 + random(`ay${id}`) * 0.01,
        kx: 1 + Math.floor(random(`kx${id}`) * 2),
        ky: 1 + Math.floor(random(`ky${id}`) * 2),
        px: random(`px${id}`),
        py: random(`py${id}`),
        r: 2.5 + random(`r${id}`) * 3,
        tw: random(`tw${id}`),
      });
    }
  }
  return out;
};

// Each node joins its two nearest neighbours. Each hub joins its five nearest nodes.
const buildEdges = (nodes: Node[], hubs: Pt[], aspect: number, key: string): { edges: Edge[]; hubLinks: number[][] } => {
  const d = (p: Pt, q: Pt) => Math.hypot((p.x - q.x) * aspect, p.y - q.y);
  const seen = new Set<string>();
  const edges: Edge[] = [];
  nodes.forEach((n, i) => {
    nodes
      .map((m, j) => ({ j, dist: i === j ? Infinity : d(n.base, m.base) }))
      .sort((p, q) => p.dist - q.dist)
      .slice(0, 3)
      .forEach(({ j }) => {
        const id = i < j ? `${i}-${j}` : `${j}-${i}`;
        if (seen.has(id)) return;
        seen.add(id);
        edges.push({
          a: i,
          b: j,
          cycles: 2 + Math.floor(random(`c${key}${id}`) * 3),
          phase: random(`p${key}${id}`),
          pulse: random(`u${key}${id}`) < 0.45,
        });
      });
  });
  const hubLinks = hubs.map((h) =>
    nodes
      .map((m, j) => ({ j, dist: d(h, m.base) }))
      .sort((p, q) => p.dist - q.dist)
      .slice(0, 5)
      .map((x) => x.j),
  );
  return { edges, hubLinks };
};

const frac = (v: number) => v - Math.floor(v);
const TAU = Math.PI * 2;

const Network: React.FC<{ layout: Layout; seed: string }> = ({ layout, seed }) => {
  const frame = useCurrentFrame();
  const { width: W, height: H, durationInFrames } = useVideoConfig();
  const t = frame / durationInFrames; // 0..1 over the loop

  const { nodes, edges, hubLinks } = React.useMemo(() => {
    const n = buildNodes(layout, seed);
    return { nodes: n, ...buildEdges(n, layout.hubs, W / H, seed) };
  }, [layout, seed, W, H]);

  const pos = nodes.map((n) => ({
    x: (n.base.x + n.ax * Math.sin(TAU * (n.kx * t + n.px))) * W,
    y: (n.base.y + n.ay * Math.sin(TAU * (n.ky * t + n.py))) * H,
  }));
  const hubs = layout.hubs.map((h, i) => ({
    x: (h.x + 0.004 * Math.sin(TAU * (t + i * 0.2))) * W,
    y: (h.y + 0.004 * Math.cos(TAU * (t + i * 0.2))) * H,
  }));

  // How active each rule is now (0..1). `local` is the frame inside that rule's own slot.
  const local = RULES.map((_, i) => (((frame - i * SLOT) % durationInFrames) + durationInFrames) % durationInFrames);
  const active = local.map((f) =>
    interpolate(f, [0, FADE, SLOT - FADE, SLOT], [0, 1, 1, 0], {
      extrapolateLeft: "clamp",
      extrapolateRight: "clamp",
      easing: Easing.bezier(0.16, 1, 0.3, 1),
    }),
  );
  // Light near the active hub: 1 at the hub, 0 at `reach` away.
  const reach = Math.min(W, H) * 0.42;
  const heat = (x: number, y: number) =>
    hubs.reduce((sum, h, i) => sum + active[i] * Math.max(0, 1 - Math.hypot(x - h.x, y - h.y) / reach), 0);

  const cap = layout.caption;

  return (
    <AbsoluteFill style={{ backgroundColor: BG }}>
      <AbsoluteFill
        style={{
          background: `radial-gradient(ellipse at 55% 40%, rgba(40, 62, 150, 0.42), rgba(5, 7, 15, 0) 62%)`,
        }}
      />
      <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`} style={{ position: "absolute", inset: 0 }}>
        <defs>
          <radialGradient id="glow">
            <stop offset="0%" stopColor={`rgba(${HOT}, 0.9)`} />
            <stop offset="35%" stopColor={`rgba(${HOT}, 0.28)`} />
            <stop offset="100%" stopColor={`rgba(${HOT}, 0)`} />
          </radialGradient>
        </defs>

        {/* The quiet network */}
        {edges.map((e) => {
          const a = pos[e.a];
          const b = pos[e.b];
          const h = heat((a.x + b.x) / 2, (a.y + b.y) / 2);
          const p = frac(e.cycles * t + e.phase);
          return (
            <g key={`${e.a}-${e.b}`}>
              <line x1={a.x} y1={a.y} x2={b.x} y2={b.y} stroke={`rgba(${LINE}, ${0.2 + 0.5 * h})`} strokeWidth={1.5 + h} />
              {e.pulse ? (
                <circle
                  cx={a.x + (b.x - a.x) * p}
                  cy={a.y + (b.y - a.y) * p}
                  r={2.6 + 2 * h}
                  fill={`rgba(${HOT}, ${Math.sin(Math.PI * p) * (0.45 + 0.55 * h)})`}
                />
              ) : null}
            </g>
          );
        })}
        {nodes.map((n, i) => {
          const h = heat(pos[i].x, pos[i].y);
          const twinkle = 0.5 + 0.5 * Math.sin(TAU * (3 * t + n.tw));
          return (
            <circle
              key={i}
              cx={pos[i].x}
              cy={pos[i].y}
              r={n.r * (1 + 0.5 * h)}
              fill={`rgba(${h > 0.5 ? HOT : LINE}, ${0.32 + 0.18 * twinkle + 0.5 * h})`}
            />
          );
        })}

        {/* Hub to hub: the signal moves to the next rule at the end of each slot */}
        {hubs.map((h, i) => {
          const next = hubs[(i + 1) % hubs.length];
          const go = interpolate(local[i], [SLOT - 34, SLOT], [0, 1], {
            extrapolateLeft: "clamp",
            extrapolateRight: "clamp",
            easing: Easing.bezier(0.45, 0, 0.55, 1),
          });
          const lit = Math.max(active[i], active[(i + 1) % hubs.length]);
          return (
            <g key={`link-${i}`}>
              <line x1={h.x} y1={h.y} x2={next.x} y2={next.y} stroke={`rgba(${HOT}, ${0.1 + 0.3 * lit})`} strokeWidth={2} strokeDasharray="2 10" />
              {go > 0 && go < 1 ? (
                <>
                  <circle cx={h.x + (next.x - h.x) * go} cy={h.y + (next.y - h.y) * go} r={46} fill="url(#glow)" />
                  <circle cx={h.x + (next.x - h.x) * go} cy={h.y + (next.y - h.y) * go} r={7} fill="#FFFFFF" />
                </>
              ) : null}
            </g>
          );
        })}

        {/* The five hubs */}
        {hubs.map((h, i) => {
          const a = active[i];
          const ring = frac(local[i] / 60);
          return (
            <g key={`hub-${i}`}>
              {hubLinks[i].map((j) => (
                <line key={j} x1={h.x} y1={h.y} x2={pos[j].x} y2={pos[j].y} stroke={`rgba(${HOT}, ${0.12 + 0.6 * a})`} strokeWidth={1.5 + 1.5 * a} />
              ))}
              <circle cx={h.x} cy={h.y} r={50 + 120 * a} fill="url(#glow)" opacity={0.3 + 0.7 * a} />
              <circle cx={h.x} cy={h.y} r={26 + 110 * ring} fill="none" stroke={`rgba(${HOT}, ${(1 - ring) * 0.7 * a})`} strokeWidth={2.5} />
              <circle cx={h.x} cy={h.y} r={22 + 6 * a} fill={BG} stroke={`rgba(${HOT}, ${0.45 + 0.55 * a})`} strokeWidth={3} />
              <circle cx={h.x} cy={h.y} r={7 + 6 * a} fill={`rgba(255, 255, 255, ${0.5 + 0.5 * a})`} />
            </g>
          );
        })}

        {/* A thin line from the active hub to its caption */}
        {hubs.map((h, i) => (
          <polyline
            key={`lead-${i}`}
            points={`${h.x},${h.y + 30} ${h.x},${cap.y * H - 44} ${cap.x * W},${cap.y * H - 44}`}
            fill="none"
            stroke={`rgba(${HOT}, ${0.55 * active[i]})`}
            strokeWidth={2}
          />
        ))}
      </svg>

      {/* Edge shade, so the caption always sits on a dark field */}
      <AbsoluteFill style={{ background: `linear-gradient(180deg, rgba(5, 7, 15, 0) 52%, rgba(5, 7, 15, 0.86) 84%)` }} />

      {RULES.map((rule, i) => (
        <div
          key={rule}
          style={{
            position: "absolute",
            left: cap.x * W,
            top: cap.y * H,
            width: cap.width * W,
            fontFamily,
            opacity: active[i],
            translate: interpolate(local[i], [0, FADE], ["0px 26px", "0px 0px"], {
              extrapolateLeft: "clamp",
              extrapolateRight: "clamp",
              easing: Easing.bezier(0.16, 1, 0.3, 1),
            }),
          }}
        >
          <div style={{ color: `rgb(${HOT})`, fontSize: cap.size * 0.42, fontWeight: 500, letterSpacing: "0.14em" }}>
            {`0${i + 1} / 0${RULES.length}`}
          </div>
          <div style={{ color: "#FFFFFF", fontSize: cap.size, fontWeight: 700, lineHeight: 1.08, letterSpacing: "-0.02em", marginTop: 14, textWrap: "balance" }}>
            {rule}
          </div>
        </div>
      ))}
    </AbsoluteFill>
  );
};

const Wide: React.FC = () => <Network layout={WIDE} seed="wide" />;
const Tall: React.FC = () => <Network layout={TALL} seed="tall" />;

export const MyComposition = () => {
  return (
    <>
      <Composition id="Think" component={Wide} durationInFrames={DURATION} fps={FPS} width={1920} height={1080} />
      <Composition id="ThinkTall" component={Tall} durationInFrames={DURATION} fps={FPS} width={1080} height={1350} />
    </>
  );
};
