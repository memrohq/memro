// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import GraphModel from "graphology";
import Sigma from "sigma";
import LayoutWorker from "./graphLayout?worker";
import { Icon, PageHeader, Empty, Drawer, TypePill, TYPE_INFO, formatDate } from "../components/ui";
import { api } from "../lib/api";

// The memory graph, drawn with WebGL (sigma.js) in 2D: thousands of nodes stay
// smooth, people and companies are labelled, hovering lights up a node's
// neighbourhood. A view is capped (SIZES) by design; the summary view for
// millions of memories builds on this (see docs/decisions).

const SIZES = [300, 1000, 5000]; // 5,000 is the server's maximum

// Keep each hue legible on its theme's canvas. Names and spatial separation
// also identify the groups when hues look alike or the palette repeats.
const CLUSTER_COLORS = {
  light: ["#2563cf", "#c45210", "#148051", "#7947ca", "#c02b72", "#087f88",
    "#9f6800", "#187bb5", "#cd3540", "#607e12", "#a638ac", "#92583e"],
  dark: ["#609bff", "#ff914d", "#35ce8b", "#aa8bff", "#fa78ad", "#32c4c9",
    "#f6c343", "#59c2ff", "#ff6b63", "#acce54", "#de80ed", "#d6a184"],
};
const clusterColor = (palette, i) => palette.clusters[i % palette.clusters.length];

/** Link styles, keyed by link type from GET /memory/graph. */
const LINK_INFO = {
  updates: { label: "Replaces", color: "--danger" },
  extends: { label: "Extends", color: "--accent" },
  derives: { label: "Derived from", color: "--t-episodic" },
  associated: { label: "Related", color: "--ok" },
  causes: { label: "Causes", color: "--warn" },
  mentions: { label: "Mentions", color: "--subtle" },
  same_session: { label: "Same conversation", color: "--muted" },
};

// Browsers may shorten a token to #rgb; colours here are mixed as #rrggbb.
const cssVar = (name) => {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim() || "#888888";
  return /^#[0-9a-f]{3}$/i.test(v) ? `#${[...v.slice(1)].map((c) => c + c).join("")}` : v;
};
const endId = (end) => (typeof end === "object" ? end.id : end);
// #rrggbb as rgba() with an alpha, for faint links and dimmed nodes (WebGL
// doesn't take 8-digit hex).
const alpha = (hex, a) => {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  return m ? `rgba(${parseInt(m[1], 16)},${parseInt(m[2], 16)},${parseInt(m[3], 16)},${a})` : hex;
};

// Solid colour part way from a to b; WebGL washes out transparent nodes, so
// dimmed nodes are mixed towards the background instead.
const mix = (a, b, t) => {
  const p = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
  if (!/^#[0-9a-f]{6}$/i.test(a) || !/^#[0-9a-f]{6}$/i.test(b)) return a;
  const [x, y] = [p(a), p(b)];
  return `#${x.map((v, i) => Math.round(v + (y[i] - v) * t).toString(16).padStart(2, "0")).join("")}`;
};

// The label box shown on hover, in the theme's colours (sigma's default is
// white, unreadable in dark mode).
const hoverDrawer = (pal) => (ctx, data, settings) => {
  const size = settings.labelSize, font = settings.labelFont, weight = settings.labelWeight;
  ctx.font = `${weight} ${size}px ${font}`;
  const label = short(data.label, ctx.canvas.clientWidth < 500 ? 36 : 60);
  const w = label ? ctx.measureText(label).width + 12 : 0, h = size + 10;
  ctx.fillStyle = pal.surface;
  ctx.strokeStyle = label ? pal.line : pal.highlight;
  ctx.lineWidth = label ? 1 : 2;
  ctx.beginPath();
  ctx.arc(data.x, data.y, data.size + 3, 0, Math.PI * 2);
  ctx.fill(); ctx.stroke();
  if (label) {
    const x = Math.max(2, Math.min(ctx.canvas.clientWidth - w - 2, data.x + data.size + 6));
    const y = Math.max(2, Math.min(ctx.canvas.clientHeight - h - 2, data.y - h / 2));
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, 6);
    ctx.fill(); ctx.stroke();
    ctx.fillStyle = pal.ink;
    ctx.fillText(label, x + 6, y + h / 2 + size / 3, Math.max(1, ctx.canvas.clientWidth - 16));
  }
};

// Keep the neutral light surface and the deeper Observatory background (ADR 0031).
const readPalette = () => {
  const dark = document.documentElement.classList.contains("dark");
  const muted = cssVar("--muted"), surface = cssVar("--surface"), ink = cssVar("--ink"), accent = cssVar("--accent");
  return {
    dark,
    clusters: CLUSTER_COLORS[dark ? "dark" : "light"],
    highlight: dark ? "#ffffff" : accent,

    bg: dark ? "#06070c" : surface,
    calm: dark
      ? { memory: "#7d88b8", entity: "#e8ecff", edge: mix("#06070c", "#96aaff", 0.16) }
      : { memory: mix(muted, surface, 0.68), entity: mix(ink, surface, 0.22), edge: mix(surface, ink, 0.1) },
    ...readTokens(),
  };
};
const readTokens = () => ({
  type: Object.fromEntries(Object.keys(TYPE_INFO).map((t) => [t, cssVar(`--t-${t}`)])),
  entity: cssVar("--muted"),
  ink: cssVar("--ink"),
  muted: cssVar("--muted"),
  surface: cssVar("--surface"),
  line: cssVar("--line-strong"),
  link: Object.fromEntries(Object.entries(LINK_INFO).map(([k, v]) => [k, cssVar(v.color)])),
});

// Keep annotations above the WebGL layers. Only project cached island bounds
// on camera moves, never walk all nodes per frame.
function drawClusters(renderer, canvas, clusters, palette, focus) {
  const { width, height } = renderer.getDimensions();
  const dpr = window.devicePixelRatio || 1;
  if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
  }
  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);
  if (focus || renderer.getCamera().ratio < 0.72) return;
  const placed = [];
  ctx.font = `600 ${width < 520 ? 11 : 12}px Geist, system-ui, sans-serif`;
  ctx.textBaseline = "middle";
  for (const c of clusters) {
    const center = renderer.graphToViewport(c.center);
    if (center.x < 0 || center.y < 0 || center.x > width || center.y > height) continue;
    const top = renderer.graphToViewport(c.top);
    if (palette.dark) {
      const radius = Math.max(30, (center.y - top.y) * 1.5);
      const halo = ctx.createRadialGradient(center.x, center.y, 0, center.x, center.y, radius);
      halo.addColorStop(0, alpha(c.color, 0.16));
      halo.addColorStop(1, alpha(c.color, 0));
      ctx.fillStyle = halo;
      ctx.fillRect(center.x - radius, center.y - radius, radius * 2, radius * 2);
    }
    const compact = width < 520;
    const count = c.size.toLocaleString();
    const name = compact ? short(c.name.replace(/\s+(\S).*$/, " $1."), 12) : short(c.name, 26);
    const label = `${name} · ${count}`;
    const w = Math.min(ctx.measureText(label).width + 26, compact ? 96 : 218, width - 12);
    if (w < 28) continue;
    const x = Math.max(6, Math.min(width - w - 6, center.x - w / 2));
    const y = [0, -25, 25, -50, 50].map((dy) => Math.max(6, top.y - (compact ? 27 : 32) + dy))
      .find((y) => y <= height - 28 && !placed.some((p) =>
        Math.abs(y - p.y) < 25 && x < p.x + p.w + 2 && p.x < x + w + 2));
    if (y == null) continue;
    placed.push({ x, y, w });
    ctx.fillStyle = alpha(palette.surface, 0.96);
    ctx.strokeStyle = palette.line;
    ctx.beginPath();
    ctx.roundRect(x, y, w, 22, 11);
    ctx.fill(); ctx.stroke();
    ctx.fillStyle = c.color;
    ctx.beginPath(); ctx.arc(x + 11, y + 11, 3.5, 0, 2 * Math.PI); ctx.fill();
    ctx.fillStyle = palette.ink;
    ctx.fillText(label, x + 19, y + 11, w - 26);
  }
}

const motion = (duration) => window.matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : duration;

/** Theme colors, re-read whenever the page's theme class changes (the app
 * switches it after this view has rendered, so a prop alone is too early). */
function usePalette() {
  const [palette, setPalette] = useState(readPalette);
  useEffect(() => {
    const mo = new MutationObserver(() => setPalette(readPalette()));
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "data-theme"] });
    setPalette(readPalette());
    return () => mo.disconnect();
  }, []);
  return palette;
}

const ToolButton = ({ icon, label, onClick, active }) => (
  <button onClick={onClick} title={label} aria-label={label} aria-pressed={active}
    className={`size-9 rounded-[10px] border flex items-center justify-center transition-colors ${active ? "bg-accent text-on-accent border-accent" : "bg-surface/90 text-muted border-line hover:text-ink hover:border-line-strong"}`}>
    <Icon name={icon} className="!text-[18px]" />
  </button>
);

const Toggle = ({ on, onChange, children }) => (
  <label className="inline-flex items-center gap-2 text-[12.5px] text-muted cursor-pointer select-none">
    <input type="checkbox" checked={on} onChange={(e) => onChange(e.target.checked)} className="accent-[var(--accent)]" />
    {children}
  </label>
);

// A node's neighbours (near) and, for depth 2, theirs (far): its blast radius.
// The second ring is capped (300) so a hub doesn't light up the whole graph.
function rings(g, focus, depth) {
  const near = new Set(g.neighbors(focus));
  const far = new Set();
  if (depth > 1) {
    for (const n of near) {
      for (const m of g.neighbors(n)) {
        if (m !== focus && !near.has(m)) far.add(m);
        if (far.size >= 300) break;
      }
      if (far.size >= 300) break;
    }
  }
  return { focus, near, far };
}

const short = (s, n = 60) => (s && s.length > n ? `${s.slice(0, n - 1)}…` : s || "");

// path, title, description and height let another page show someone else's
// graph, e.g. an organisation's end user (ADR 0030). path has no limit; the
// size picker adds it.
export default function Graph({ apiBase, auth, onOpenMemories, path = "/memory/graph", title = "Memory graph",
  description = "Explore the people and conversations that connect your memories.",
  height }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [size, setSize] = useState(SIZES[0]);
  const [showEntities, setShowEntities] = useState(true);
  const [showSessions, setShowSessions] = useState(true);
  const [selected, setSelected] = useState(null);
  const [query, setQuery] = useState("");
  const [layout, setLayout] = useState(null);
  const [detail, setDetail] = useState(null);
  const [active, setActive] = useState(0);
  const [legend, setLegend] = useState(false);
  const searchRef = useRef(null);
  const request = useRef(0);
  const [portrait, setPortrait] = useState(() => window.innerWidth < 768);
  const [colorBy, setColorBy] = useState("cluster");
  const colorRef = useRef(colorBy);
  const ringsRef = useRef(null); // { focus, near: Set, far: Set } for hover or selection
  const matchRef = useRef(new Set()); // search hits, highlighted while typing
  const boxRef = useRef(null);
  useEffect(() => {
    const media = window.matchMedia("(max-width: 767px)");
    const change = () => setPortrait(media.matches);
    media.addEventListener("change", change);
    return () => media.removeEventListener("change", change);
  }, []);
  // Full screen: the graph covers the whole window as an overlay, and also
  // asks the browser for real full screen. Browsers may refuse that (it needs
  // a direct click and can be blocked), and the overlay works either way.
  // Esc, the button, or leaving browser full screen exits.
  const [full, setFull] = useState(false);
  useEffect(() => {
    requestAnimationFrame(() => { sigmaRef.current?.resize(true); sigmaRef.current?.refresh(); });
    if (!full) return;
    const onKey = (e) => { if (e.key === "Escape" && !e.defaultPrevented && !selRef.current) setFull(false); };
    const onChange = () => { if (!document.fullscreenElement) setFull(false); };
    window.addEventListener("keydown", onKey);
    document.addEventListener("fullscreenchange", onChange);
    return () => { window.removeEventListener("keydown", onKey); document.removeEventListener("fullscreenchange", onChange); };
  }, [full]);
  const toggleFull = useCallback(() => {
    if (full) {
      setFull(false);
      if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    } else {
      setFull(true);
      document.documentElement.requestFullscreen?.().catch(() => {}); // best effort
    }
  }, [full]);
  const sigmaRef = useRef(null);
  const hoverRef = useRef(null); // node under the pointer
  const selRef = useRef(null);
  const palette = usePalette();

  const { sessionToken } = auth;
  const load = useCallback(async () => {
    const id = ++request.current;
    setError(null);
    setData(null);
    setSelected(null);
    setQuery("");
    setActive(0);
    setDetail(null);
    try {
      const result = await api(apiBase, `${path}${path.includes("?") ? "&" : "?"}limit=${size}`, { auth: { sessionToken } });
      if (id === request.current) setData(result);
    } catch {
      if (id === request.current) setError("Check your connection and try again.");
    }
  }, [apiBase, sessionToken, path, size]);
  useEffect(() => { load(); return () => { request.current++; }; }, [load]);

  const topology = useMemo(() => {
    if (!data?.nodes.length) return null;
    const g = new GraphModel({ type: "undirected" });
    for (const n of data.nodes) {
      if (showEntities || n.kind !== "entity") g.addNode(n.id, n);
    }
    for (const l of data.links) {
      const s = endId(l.source), t = endId(l.target);
      if (s === t || !g.hasNode(s) || !g.hasNode(t) || g.hasEdge(s, t)) continue;
      if (!showSessions && l.type === "same_session") continue;
      g.addEdge(s, t, { type: "line", linkType: l.type });
    }
    return g;
  }, [data, showEntities, showSessions]);

  useEffect(() => {
    if (!topology?.order) return;
    const worker = new LayoutWorker();
    worker.onmessage = ({ data }) => { setLayout({ ...data, topology }); worker.terminate(); };
    worker.onerror = () => setError("The graph could not be arranged. Try loading it again.");
    worker.postMessage({ ids: topology.nodes(), edges: topology.mapEdges((e, a, s, t) => [s, t]),
      aspect: portrait ? 0.8 : 1.9 });
    return () => worker.terminate();
  }, [topology, portrait]);

  const model = useMemo(() => {
    if (!topology || layout?.topology !== topology) return null;
    const g = topology.copy();
    const clusters = layout.groups.flatMap((ids, i) => {
      if (ids.length < 2 || !g.degree(ids[0])) return [];
      const hub = ids.find((id) => g.getNodeAttribute(id, "kind") === "entity");
      if (!hub && i >= 8) return [];
      const points = ids.map((id) => layout.positions[id]);
      const x = points.reduce((n, p) => n + p.x, 0) / points.length;
      const y = points.reduce((n, p) => n + p.y, 0) / points.length;
      const name = hub ? g.getNodeAttribute(hub, "label").replace(/\b\w/g, (c) => c.toUpperCase()) : `Group ${i + 1}`;
      return [{ community: i, color: clusterColor(palette, i), name, hub, size: ids.length,
        center: { x, y }, top: { x, y: Math.max(...points.map((p) => p.y)) } }];
    });
    g.setAttribute("clusters", clusters);
    const scale = Math.min(1, Math.sqrt((portrait ? 140 : 580) / g.order) ** 0.65);
    let index = 0;
    g.forEachNode((id, a) => {
      const deg = g.degree(id);
      const entity = a.kind === "entity";
      const pos = layout.positions[id], typeColor = palette.type[a.memory_type] || palette.muted;
      const recency = 1 - index++ / g.order; // API order is newest first.
      const radius = entity ? Math.min(5 + Math.sqrt(deg), 12) : 1.5 + Math.min(4, Math.sqrt(deg) * 0.9) + recency * 1.6;
      g.mergeNodeAttributes(id, {
        ...pos, size: radius * scale, color: entity ? palette.entity : typeColor,
        typeColor: entity ? palette.entity : typeColor,
        calm: entity ? palette.calm.entity : mix(palette.calm.memory, typeColor, 0.38),
        clusterColor: clusterColor(palette, pos.community),
        label: entity ? a.label : short(a.content || a.label), zIndex: entity ? 1 : 0,
      });
    });
    g.forEachEdge((e, a) => {
      const c = palette.link[a.linkType] || palette.muted;
      // Sizes are pixels: thinner than ~1px and the line disappears.
      // Solid colours faded into the background: WebGL adds transparent lines
      // onto a dark background, so they would glare instead of fading.
      g.mergeEdgeAttributes(e, { color: mix(palette.bg, c, a.linkType === "mentions" ? 0.21 : a.linkType === "same_session" ? 0.28 : 0.58), size: a.linkType === "updates" || a.linkType === "causes" ? 2 : 1, zIndex: 0 });
    });
    return g;
  }, [topology, layout, palette, portrait]);

  // Renderer and layout. ForceAtlas2 runs in a worker so the page stays
  // responsive, then stops once the shape has settled.
  useEffect(() => {
    if (!model || !boxRef.current || model.order === 0) return;
    const container = boxRef.current;
    const cameraDuration = motion(550);
    let renderer;
    try {
      renderer = new Sigma(model, container, {
        stagePadding: portrait ? 26 : 36,
        hideEdgesOnMove: model.order > 2000,
        hideLabelsOnMove: model.order > 2000,
        defaultDrawNodeLabel: (ctx, node, settings) => {
          if (!renderer || renderer.getCamera().ratio >= 0.72) return;
          const text = short(node.label, 34);
          ctx.font = `${settings.labelWeight} ${settings.labelSize}px ${settings.labelFont}`;
          ctx.fillStyle = palette.ink;
          const { width, height } = renderer.getDimensions();
          const w = ctx.measureText(text).width;
          const right = node.x + node.size + 4;
          const x = right + w <= width - 6 ? right : node.x - node.size - 4 - w;
          const y = Math.max(settings.labelSize + 2, Math.min(height - 6, node.y + 4));
          ctx.fillText(text, Math.max(6, x), y, Math.max(1, width - 12));
        },
        renderEdgeLabels: false,
        labelFont: '"Geist", ui-sans-serif, system-ui, sans-serif',
        labelSize: 12,
        labelWeight: "600",
        labelColor: { color: palette.ink },
        labelDensity: 0.6,
        labelGridCellSize: 90,
        labelRenderedSizeThreshold: 9,
        defaultEdgeType: "line",
        zIndex: true,
        defaultDrawNodeHover: hoverDrawer(palette),
        minCameraRatio: 0.05,
        maxCameraRatio: 4,
        nodeReducer: (id, attrs) => {
          const mode = colorRef.current, cluster = mode === "cluster";
          const base = { ...attrs, color: cluster ? attrs.clusterColor : mode === "type" ? attrs.typeColor : attrs.calm };
          const rings = ringsRef.current;
          if (rings) {
            // The inspector already contains the selected label. Keep the
            // focus ring visible without a tooltip covering the node.
            if (id === rings.focus) return { ...base, color: mode === "calm" ? palette.highlight : base.color,
              label: selRef.current ? "" : attrs.label, zIndex: 4, highlighted: true };
            // Neighbouring memories can be dozens: they light up, and only people
            // and companies are labelled (the side card lists the memories).
            if (rings.near.has(id)) return { ...base, color: colorRef.current === "calm" ? palette.highlight : base.color,
              forceLabel: false, label: attrs.kind === "entity" ? attrs.label : "", zIndex: 3 };
            // The blast radius' second ring: present, but clearly behind the first.
            if (rings.far.has(id)) return { ...base, color: mix(base.color, palette.bg, 0.55), label: "", zIndex: 2 };
            return { ...base, color: mix(base.color, palette.bg, 0.85), label: "", zIndex: 0 };
          }
          if (matchRef.current.size) {
            return matchRef.current.has(id)
              // Memory hits can be hundreds: colour them all, label only people and
              // companies (the dropdown lists the memories).
              ? { ...base, color: palette.highlight, forceLabel: false, label: attrs.kind === "entity" ? attrs.label : "", size: Math.max(attrs.size, 5), zIndex: 3 }
              : { ...base, color: mix(base.color, palette.bg, 0.85), label: "", zIndex: 0 };
          }
          return base;
        },
        edgeReducer: (id, attrs) => {
          const rings = ringsRef.current;
          const restEdge = colorRef.current === "calm" ? { ...attrs, color: palette.calm.edge } : attrs;
          if (!rings) return matchRef.current.size ? { ...attrs, hidden: true } : restEdge;
          const [a, b] = model.extremities(id);
          const touches = (n) => n === rings.focus || rings.near.has(n);
          if (touches(a) && touches(b) && (a === rings.focus || b === rings.focus)) {
            return { ...attrs, color: mix(palette.bg, palette.link[attrs.linkType] || palette.muted, 0.9), size: Math.max(attrs.size, 1.4), zIndex: 2 };
          }
          if (touches(a) || touches(b)) return { ...attrs, color: mix(palette.bg, palette.muted, 0.25), zIndex: 1 };
          return { ...attrs, hidden: true };
        },
      });
    } catch {
      container.replaceChildren();
      setError("The graph needs WebGL. Enable graphics acceleration in your browser and try again.");
      return;
    }
    sigmaRef.current = renderer;
    const annotations = document.createElement("canvas");
    annotations.setAttribute("aria-hidden", "true");
    annotations.style.cssText = "position:absolute;inset:0;width:100%;height:100%;pointer-events:none";
    container.append(annotations);
    const clusters = model.getAttribute("clusters");
    renderer.on("afterRender", () => drawClusters(renderer, annotations, clusters, palette, ringsRef.current?.focus || matchRef.current.size));
    // Sigma normalizes actual node bounds on both axes. Finish at its padded
    // default camera and let any user interaction interrupt the reveal.
    if (cameraDuration && !selRef.current) {
      renderer.getCamera().setState({ ratio: 1.14 });
      renderer.getCamera().animatedReset({ duration: cameraDuration });
    }
    // Hover shows a node's neighbours; a selection keeps its blast radius
    // (two rings) until something else is chosen.
    const setRings = () => {
      const focus = selRef.current || hoverRef.current;
      ringsRef.current = focus && model.hasNode(focus) ? rings(model, focus, selRef.current ? 2 : 1) : null;
      renderer.refresh({ skipIndexation: true });
    };
    renderer.on("enterNode", ({ node }) => { hoverRef.current = node; boxRef.current.style.cursor = "pointer"; setRings(); });
    renderer.on("leaveNode", () => { hoverRef.current = null; boxRef.current.style.cursor = "default"; setRings(); });
    renderer.on("clickNode", ({ node }) => { setQuery(""); setSelected(node); });
    renderer.on("clickStage", () => { setQuery(""); setSelected(null); });

    return () => {
      renderer.kill();
      annotations.remove();
      sigmaRef.current = null;
      hoverRef.current = null;
      ringsRef.current = null;
    };
  }, [model, palette, portrait]);

  // Selection lights up its neighbourhood and moves the camera to it.
  useEffect(() => {
    selRef.current = selected;
    const r = sigmaRef.current;
    if (!r) return;
    ringsRef.current = selected && model?.hasNode(selected) ? rings(model, selected, 2) : null;
    r.refresh({ skipIndexation: true });
    if (selected && model?.hasNode(selected)) {
      const pos = r.getNodeDisplayData(selected);
      if (!pos) return;
      // Aim at the unobscured area beside (or above) the inspector.
      const { width, height } = r.getDimensions();
      const ratio = Math.min(r.getCamera().ratio, 0.42);
      const cameraState = { x: pos.x, y: pos.y, ratio, angle: 0 };
      const target = r.viewportToFramedGraph(width < 640
        ? { x: width / 2, y: height * 0.81 }
        : { x: width / 2 + 160, y: height / 2 }, { cameraState });
      r.getCamera().animate({ ...target, ratio, angle: 0 }, { duration: motion(500) });
    }
  }, [selected, model]);

  const fit = useCallback(() => { setSelected(null); sigmaRef.current?.getCamera().animatedReset({ duration: motion(400) }); }, []);
  const zoom = useCallback((f) => {
    const cam = sigmaRef.current?.getCamera();
    if (cam) f > 1 ? cam.animatedUnzoom({ duration: motion(250), factor: f }) : cam.animatedZoom({ duration: motion(250), factor: 1 / f });
  }, []);

  // Search: people, companies and memory text; Enter jumps to the best match.
  const matches = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q || !model) return [];
    const out = [];
    model.forEachNode((id, a) => {
      const text = (a.kind === "entity" ? a.label : a.content || a.label || "").toLowerCase();
      if (text.includes(q)) out.push({ id, a, score: (a.kind === "entity" ? 2 : 0) + (text.startsWith(q) ? 1 : 0) + model.degree(id) / 1000 });
    });
    return out.sort((x, y) => y.score - x.score).slice(0, 8);
  }, [query, model]);

  // Every match is highlighted while typing (up to 500), not only the list's 8.
  useEffect(() => {
    const q = query.trim().toLowerCase();
    const hits = new Set();
    if (q && model) model.forEachNode((id, a) => {
      if (hits.size < 500 && (a.kind === "entity" ? a.label : a.content || a.label || "").toLowerCase().includes(q)) hits.add(id);
    });
    matchRef.current = hits;
    sigmaRef.current?.refresh({ skipIndexation: true });
  }, [query, model]);

  useEffect(() => { colorRef.current = colorBy; sigmaRef.current?.refresh({ skipIndexation: true }); }, [colorBy]);
  const clusters = model?.getAttribute("clusters") || [];

  const sel = selected && model?.hasNode(selected) ? model.getNodeAttributes(selected) : null;
  const neighbours = useMemo(() => {
    const groups = new Map();
    if (!sel) return groups;
    for (const link of data.links) {
      const from = endId(link.source), to = endId(link.target);
      if (from !== selected && to !== selected) continue;
      if (!showSessions && link.type === "same_session") continue;
      const id = from === selected ? to : from;
      if (!model.hasNode(id)) continue;
      const inverse = { updates: "Replaced by", extends: "Extended by", derives: "Derived memories", causes: "Caused by", mentions: "Mentioned in" };
      const label = (to === selected && inverse[link.type]) || LINK_INFO[link.type]?.label || link.type;
      if (!groups.has(label)) groups.set(label, []);
      groups.get(label).push({ id, node: model.getNodeAttributes(id), type: link.type });
    }
    return groups;
  }, [data, model, selected, sel, showSessions]);

  const [saved, setSaved] = useState(null);
  const personal = path === "/memory/graph";
  useEffect(() => {
    if (!personal || sel?.kind !== "memory") return;
    let current = true;
    api(apiBase, `/memory/history/${selected}`, { auth: { sessionToken } }).then(({ history }) => {
      const created = history.find((h) => h.action === "memory.create");
      if (current && created) setSaved({ id: selected, at: created.at });
    }).catch(() => {}); // Older memories may have no audit history.
    return () => { current = false; };
  }, [apiBase, sessionToken, personal, selected, sel?.kind]);

  const openMemory = async () => {
    setDetail({ id: selected });
    try {
      const { root_memory } = await api(apiBase, `/memory/chain/${selected}`, { auth });
      setDetail((d) => d?.id === selected ? { id: selected, text: root_memory.content } : d);
    } catch {
      setDetail((d) => d?.id === selected ? { id: selected, failed: true } : d);
    }
  };
  const select = (id) => { setQuery(""); setActive(0); setSelected(id); };
  const close = () => { setSelected(null); searchRef.current?.focus({ preventScroll: true }); };
  const memoryCount = data?.nodes.filter((n) => n.kind === "memory").length ?? 0;
  const entityCount = data?.nodes.filter((n) => n.kind === "entity").length ?? 0;
  const linkTypes = [...new Set((data?.links || []).map((l) => l.type))].filter((t) =>
    LINK_INFO[t] && (showSessions || t !== "same_session") && (showEntities || t !== "mentions"));

  return (
    <div className="space-y-4">
      {(title || description) && (
        <PageHeader title={title} description={description}>
          <Toggle on={showEntities} onChange={(v) => { setSelected(null); setShowEntities(v); }}>People &amp; companies</Toggle>
          <Toggle on={showSessions} onChange={setShowSessions}>Conversations</Toggle>
        </PageHeader>
      )}

      {error ? (
        <div className="card">
          <Empty icon="error" title="Couldn't load the graph" action={<button onClick={load} className="btn-secondary">Try again</button>}>{error}</Empty>
        </div>
      ) : data && memoryCount === 0 ? (
        <div className="card">
          <Empty icon="bubble_chart" title="No memories yet" action={onOpenMemories && <button onClick={onOpenMemories} className="btn-secondary">Go to memories</button>}>
            Memories you save show up here as a connected graph.
          </Empty>
        </div>
      ) : (
        <div className={`flex flex-col overflow-hidden ${full ? "fixed inset-0 z-[60]" : "card relative"}`}
          onKeyDown={(e) => {
            if (e.key === "Escape" && !detail && sel && !query) { e.preventDefault(); close(); }
          }}
          style={{ height: full ? "100dvh" : height || `calc(100dvh - ${portrait ? 236 : 210}px)`, minHeight: portrait ? 530 : 440,
            backgroundColor: palette.bg, backgroundImage: `radial-gradient(${alpha(palette.muted, 0.12)} 0.7px, transparent 0.7px)`, backgroundSize: "18px 18px" }}>
          {/* Toolbar: search, size, view controls. */}
          <div className="relative z-20 flex flex-wrap items-center gap-2 bg-surface border-b border-line p-2 sm:p-3">
            <div className="relative w-full md:w-64 lg:flex-1 lg:max-w-sm">
              <Icon name="search" className="!text-[17px] absolute left-2.5 top-2 text-muted pointer-events-none" />
              <input ref={searchRef} className="input placeholder:text-muted pl-8" value={query} placeholder="Find a person or memory"
                aria-label="Search the graph" role="combobox" aria-autocomplete="list" aria-controls="graph-results"
                aria-expanded={!!query.trim()} aria-activedescendant={matches[active] ? `graph-hit-${active}` : undefined}
                onChange={(e) => { setSelected(null); setActive(0); setQuery(e.target.value); }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && matches[active]) select(matches[active].id);
                  if (e.key === "Escape" && query) { e.preventDefault(); setQuery(""); }
                  if (matches.length && ["ArrowDown", "ArrowUp"].includes(e.key)) {
                    e.preventDefault();
                    const next = (active + (e.key === "ArrowDown" ? 1 : -1) + matches.length) % matches.length;
                    setActive(next);
                    document.getElementById(`graph-hit-${next}`)?.scrollIntoView({ block: "nearest" });
                  }
                }} />
              {query.trim() && (
                <ul role="listbox" id="graph-results" aria-label="Graph results" className="absolute mt-1 w-full card p-1 shadow-pop max-h-64 overflow-y-auto">
                  {!matches.length && <li role="option" aria-disabled="true" className="p-3 text-[13px] text-muted">No matches in this view</li>}
                  {matches.map(({ id, a }, i) => (
                    <li key={id} role="option" id={`graph-hit-${i}`} aria-selected={active === i}
                      className={`cursor-pointer px-2 py-2 rounded-md text-[13px] flex gap-2 items-center hover:bg-panel ${active === i ? "bg-accent-soft" : ""}`}
                      onClick={() => select(id)}>
                      <Icon name={a.kind === "entity" ? "person" : "notes"} className="!text-[16px]" />
                      <span className="truncate">{a.kind === "entity" ? a.label : a.content}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <div className="inline-flex items-center h-9 p-0.5 rounded-[10px] bg-surface border border-line" role="group" aria-label="How many memories">
              {SIZES.map((n) => (
                <button key={n} aria-pressed={size === n} onClick={() => { setSelected(null); setSize(n); }}
                  className={`h-full px-1.5 sm:px-2.5 rounded-[8px] text-[12px] ${size === n ? "bg-panel text-ink font-medium border border-line" : "text-muted hover:text-ink border border-transparent"}`}>
                  {n.toLocaleString()}
                </button>
              ))}
            </div>
            <div className="inline-flex items-center h-9 p-0.5 rounded-[10px] bg-surface/95 border border-line" role="group" aria-label="Colour by">
              {[["calm", "Calm"], ["cluster", "Clusters"], ["type", "Types"]].map(([id, label]) => (
                <button key={id} aria-pressed={colorBy === id} onClick={() => setColorBy(id)}
                  className={`h-full px-1.5 sm:px-2.5 rounded-[8px] text-[12px] ${colorBy === id ? "bg-panel text-ink font-medium border border-line" : "text-muted hover:text-ink border border-transparent"}`}>
                  {label}
                </button>
              ))}
            </div>
            <span className="flex-1 hidden lg:block" />
            <div className="hidden lg:flex gap-2">
              <ToolButton icon="refresh" label="Reload" onClick={load} />
              <ToolButton icon={full ? "fullscreen_exit" : "fullscreen"} label={full ? "Exit full screen (Esc)" : "Full screen"} active={full} onClick={toggleFull} />
            </div>
          </div>

          <div className="relative flex-1 min-h-0">
            <div ref={boxRef} className="absolute inset-0 max-lg:bottom-11" role="img" aria-label={`Memory graph. ${clusters.map((c) => c.name).join(", ")}. Use search to select a node.`} />
            {!model && <div role="status" className="absolute inset-0 grid place-content-center justify-items-center gap-3 text-[13px] text-muted">
              <Icon name="bubble_chart" className="!text-[32px] motion-safe:animate-pulse text-accent" />
              {data ? "Arranging memories…" : "Loading memories…"}
            </div>}
            <div className={`absolute bottom-2 lg:flex-col gap-1 ${sel ? "hidden lg:flex right-[21.5rem]" : "flex right-2"}`}>
              <ToolButton icon="add" label="Zoom in" onClick={() => zoom(0.66)} />
              <ToolButton icon="remove" label="Zoom out" onClick={() => zoom(1.5)} />
              <ToolButton icon="center_focus_strong" label="Fit to view" onClick={fit} />
              <div className="flex gap-1 lg:hidden">
                <ToolButton icon="refresh" label="Reload" onClick={load} />
                <ToolButton icon={full ? "fullscreen_exit" : "fullscreen"} label={full ? "Exit full screen" : "Full screen"} active={full} onClick={toggleFull} />
              </div>
            </div>
          {sel && (
            <aside aria-label="Selected node" key={selected} className="absolute inset-x-2 bottom-2 sm:inset-x-auto sm:right-3 sm:top-3 sm:bottom-auto sm:w-80 max-h-[65%] sm:max-h-[calc(100%-24px)] card p-4 overflow-y-auto shadow-pop">
              <div className="flex items-center justify-between gap-2">
                {sel.kind === "entity" ? <h2 className="font-semibold capitalize break-words">{sel.label}</h2> : <TypePill type={sel.memory_type} />}
                <button autoFocus onClick={close} aria-label="Close details" className="btn-ghost size-8 px-0"><Icon name="close" /></button>
              </div>
              <div aria-live="polite" className="text-[13px] leading-relaxed break-words">
                {sel.kind === "memory" && <>
                  <p className="mt-2 whitespace-pre-wrap">{sel.content || sel.label}</p>
                  {sel.at && <p className="text-xs text-muted my-2">{saved?.id === selected ? `Saved ${formatDate(saved.at)}` : `Dated ${formatDate(sel.at)}`}</p>}
                  {personal && <button className="btn-primary w-full justify-center mt-1" onClick={openMemory}>Open memory <Icon name="arrow_forward" className="!text-[16px]" /></button>}
                </>}
              </div>
              {[...neighbours].map(([label, items]) => (
                <details key={label} open={items.length <= 10 || neighbours.size === 1} className="border-t border-line pt-2 mt-3">
                  <summary className="text-[12px] font-semibold cursor-pointer">{label} · {items.length}</summary>
                  <ul className="mt-1">
                    {items.map(({ id, node, type }) => (
                      <li key={id}><button onClick={() => select(id)} className="flex items-center gap-2 w-full py-1.5 text-[13px] hover:text-accent">
                        <span className="shrink-0 w-3 h-0.5" style={{ background: palette.link[type] }} />
                        <span className="truncate">{node.content || node.label}</span>
                      </button></li>
                    ))}
                  </ul>
                </details>
              ))}
            </aside>
          )}
          </div>
          <div className="px-3 sm:px-4 py-2.5 bg-surface border-t border-line text-xs text-muted space-y-2 relative">
            <div className="flex items-center justify-between gap-2">
              <p role="status" className="tabular">{model && <><b className="font-medium text-ink">{data.truncated ? "Newest " : ""}{memoryCount.toLocaleString()} memories</b>{showEntities && ` · ${entityCount} entities`} · {model.size.toLocaleString()} links</>}</p>
              <span className="hidden md:inline">Click a node for details</span>
              <button className="md:hidden font-medium text-accent" aria-expanded={legend} onClick={() => setLegend(!legend)}>Legend</button>
            </div>
            <div className={`${legend ? "flex" : "hidden"} md:flex flex-wrap gap-x-4 gap-y-2`}>
              {colorBy === "type" && Object.keys(TYPE_INFO).map((t) => <span key={t} className="inline-flex items-center gap-1.5"><span className="size-2 rounded-full" style={{ background: palette.type[t] }} />{TYPE_INFO[t].label}</span>)}
              {linkTypes.map((t) => (
                <span key={t} className="inline-flex items-center gap-1.5"><span className="h-[3px] w-4 rounded-full" style={{ background: palette.link[t] }} />{LINK_INFO[t].label}</span>
              ))}
            </div>
          </div>
          {detail && <Drawer open title="Memory" onClose={() => setDetail(null)}>
            <TypePill type={sel?.memory_type} />
            <p className="mt-4 whitespace-pre-wrap break-words text-[14px] leading-relaxed">{detail.text || (detail.failed ? "Couldn’t load this memory." : "Loading memory…")}</p>
            {detail.failed && <button className="btn-secondary mt-3" onClick={openMemory}>Try again</button>}
          </Drawer>}
        </div>
      )}
    </div>
  );
}
