import Graph from "graphology";
import forceAtlas2 from "graphology-layout-forceatlas2";
import louvain from "graphology-communities-louvain";

// Pack communities into a rectangle matching the viewport. Split by area,
// not count, so one large community can sit beside several smaller ones.
function pack(groups, x, y, w, h) {
  if (groups.length === 1) {
    const group = groups[0];
    Object.assign(group, { x: x + w / 2, y: y + h / 2, w, h });
    return;
  }
  const total = groups.reduce((n, g) => n + g.ids.length, 0);
  let i = 1, sum = groups[0].ids.length;
  while (i < groups.length - 1 && sum + groups[i].ids.length / 2 < total / 2) sum += groups[i++].ids.length;
  const split = sum / total;
  const dx = w >= h ? w * split : 0, dy = w < h ? h * split : 0;
  pack(groups.slice(0, i), x, y, dx || w, dy || h);
  pack(groups.slice(i), x + dx, y + dy, w - dx, h - dy);
}

// Run Louvain and the full warm-up in a worker. Inter-community edges still
// count towards community detection, but cannot drag the islands together.
self.onmessage = ({ data: { ids, edges, aspect } }) => {
  const graph = new Graph({ type: "undirected" });
  ids.forEach((id) => graph.addNode(id));
  edges.forEach(([a, b]) => graph.addEdge(a, b));
  if (graph.size) louvain.assign(graph, { randomWalk: false });
  const grouped = new Map();
  graph.forEachNode((id, a) => {
    const key = graph.degree(id) ? a.community : "isolated";
    if (!grouped.has(key)) grouped.set(key, { ids: [], edges: [] });
    grouped.get(key).ids.push(id);
  });
  graph.forEachEdge((e, a, s, t, from, to) => {
    if (from.community === to.community) grouped.get(from.community).edges.push([s, t]);
  });
  const groups = [...grouped.values()].sort((a, b) => b.ids.length - a.ids.length);
  pack(groups, 0, 0, aspect, 1);
  const positions = {};
  for (const [rank, group] of groups.entries()) {
    // Stagger centres within the reserved gutters so neighbouring clusters
    // remain distinct without lining their hubs up on a rigid grid.
    group.x += Math.sin(rank * 3.7) * group.w * 0.045;
    group.y += Math.cos(rank * 2.5) * group.h * 0.09;
    const local = new Graph({ type: "undirected" });
    group.ids.sort((a, b) => graph.degree(b) - graph.degree(a));
    group.ids.forEach((id, i) => {
      const angle = i * 2.39996, radius = Math.sqrt(i) * 8;
      local.addNode(id, { x: radius * Math.cos(angle), y: radius * Math.sin(angle) });
    });
    group.edges.forEach(([a, b]) => local.addEdge(a, b));
    if (local.size && local.order > 2) {
      forceAtlas2.assign(local, {
        iterations: local.order > 500 ? 55 : 90,
        settings: { ...forceAtlas2.inferSettings(local), gravity: 0.35, strongGravityMode: false,
          scalingRatio: 6, slowDown: 2, barnesHutOptimize: local.order > 150 },
      });
    }
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    local.forEachNode((id, { x, y }) => {
      x0 = Math.min(x0, x); x1 = Math.max(x1, x);
      y0 = Math.min(y0, y); y1 = Math.max(y1, y);
    });
    local.forEachNode((id, { x, y }) => {
      positions[id] = {
        x: group.x + ((x - (x0 + x1) / 2) / (x1 - x0 || 1)) * group.w * 0.82,
        y: group.y + ((y - (y0 + y1) / 2) / (y1 - y0 || 1)) * group.h * 0.72,
        community: rank,
      };
    });
  }
  self.postMessage({ positions, groups: groups.slice(0, 8).map((g) => g.ids) });
};
