// Route search over the rail graph build.ts writes, read from the mokuji file
// a payload block at a time (in a page over range requests, in Node from a
// Blob). Runs unchanged in both.
//
// A state is a station group and the line a traveller is on (-1: on the
// platform, before boarding or after walking). Riding to the next station
// costs the edge's minutes, changing line at a station costs `transfer`
// minutes, and walking to a group within 500 m costs its minutes plus
// `transfer`. A* with a straight-line bound at 320 km/h.

import { MokujiIndex } from "mokuji";

const rad = Math.PI / 180;
function metres(a, b) {
  const dLat = (b[1] - a[1]) * rad;
  const dLon = (b[0] - a[0]) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * rad) * Math.cos(b[1] * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371008.8 * Math.asin(Math.sqrt(h));
}

// The bound is the straight line between group points at 320 km/h. It is
// below any ride's cost not by speed alone (a group's point can be hundreds of
// metres from the platform an edge is measured from) but because every ride
// edge also costs half a minute, 2.7 km at that speed, and every walk at
// least `transfer` minutes. Removing the half minute would break it.
const FASTEST = 320;
const WALK_PER_MIN = 80; // metres a minute
const WALK_DETOUR = 1.25;

class Heap {
  constructor() { this.a = []; }
  get size() { return this.a.length; }
  push(item) {
    const a = this.a;
    a.push(item);
    let i = a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (a[p][0] <= a[i][0]) break;
      [a[p], a[i]] = [a[i], a[p]];
      i = p;
    }
  }
  pop() {
    const a = this.a;
    const top = a[0];
    const last = a.pop();
    if (a.length) {
      a[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1, r = l + 1;
        let m = i;
        if (l < a.length && a[l][0] < a[m][0]) m = l;
        if (r < a.length && a[r][0] < a[m][0]) m = r;
        if (m === i) break;
        [a[m], a[i]] = [a[i], a[m]];
        i = m;
      }
    }
    return top;
  }
}

export class RailGraph {
  /** @param {string | Blob | import("mokuji").Source} source */
  static async open(source, options = {}) {
    const index = await MokujiIndex.open(source, { residentDictionary: true, ...options });
    return new RailGraph(index);
  }

  constructor(index) {
    this.index = index;
    const lines = index.attrs?.lines;
    if (!Array.isArray(lines)) throw new Error("not a rail-route file: no lines in its attrs");
    this.lines = lines.map(([operator, name, speed]) => ({ operator, name, speed }));
    // A state's key packs its line into 10 bits (route).
    if (this.lines.length >= 1023) throw new Error(`${this.lines.length} lines; route() keys states by at most 1022`);
    this.perBlock = Number(index.generator?.params?.docs_per_payload_block ?? 64);
    this.nodes = new Map(); // doc → parsed payload
    this.blocks = new Set(); // payload blocks already read
  }

  get stats() { return this.index.stats; }
  get attribution() { return this.index.attribution; }

  /** The document of a station group code (jp-pois' `jp-ksj-n02:<code>`), or null. */
  async docOf(code) {
    const entry = await this.index.exact(code);
    if (!entry) return null;
    const postings = entry.inline ?? (entry.postingsLength === 0 ? this.index.implied(entry) : (await this.index.postingsSpan([entry]))[0]);
    return postings.docs[0] ?? null;
  }

  /** Reads every payload block holding one of `docs` not read yet, in one round. */
  async load(docs) {
    const want = new Set();
    for (const d of docs) {
      const b = Math.floor(d / this.perBlock);
      if (!this.blocks.has(b)) want.add(b);
    }
    if (!want.size) return;
    const all = [];
    for (const b of want) for (let d = b * this.perBlock; d < (b + 1) * this.perBlock; d++) all.push(d);
    // The last block is short; ask only for documents that exist.
    const existing = all.filter((d) => d < this.index.numDocs);
    const texts = await this.index.payloadSpan(existing);
    existing.forEach((d, i) => this.nodes.set(d, JSON.parse(texts[i])));
    for (const b of want) this.blocks.add(b);
  }

  async node(doc) {
    if (!this.nodes.has(doc)) await this.load([doc]);
    return this.nodes.get(doc);
  }

  /** Every station group, reading the whole file: [{ doc, code, name, point }]. */
  async stations() {
    const all = Array.from({ length: this.index.numDocs }, (_, d) => d);
    await this.load(all);
    return all.map((d) => { const n = this.nodes.get(d); return { doc: d, code: n.c, name: n.n, point: n.p }; });
  }

  /**
   * The quickest route by the graph's estimate between two station group
   * codes. `transfer` is the minutes a change of line costs: 8 for the
   * quickest, more for fewer changes.
   */
  async route(fromCode, toCode, { transfer = 8 } = {}) {
    const [from, to] = await Promise.all([this.docOf(fromCode), this.docOf(toCode)]);
    if (from === null || to === null) return null;
    const r = await this.routeAmong([{ doc: from, minutes: 0 }], [{ doc: to, minutes: 0 }], { transfer });
    return { from: fromCode, to: toCode, ...r };
  }

  /**
   * The quickest route from any of `sources` to any of `targets`, each a
   * station's document and the minutes it adds (a walk to it, or from it):
   * the route starts at a source already its minutes in, and ends when a
   * target's minutes are added, after at least one ride. A* towards the
   * nearest target; a state is not expanded once the end is known to be no
   * dearer than it could lead to.
   */
  async routeAmong(sources, targets, { transfer = 8 } = {}) {
    if (!sources.length || !targets.length) return { found: false, expanded: 0, stats: { ...this.stats } };
    await this.load([...sources, ...targets].map((x) => x.doc));
    const egress = new Map();
    for (const t of targets) egress.set(t.doc, Math.min(egress.get(t.doc) ?? Infinity, t.minutes));
    const goals = [...egress.keys()].map((d) => this.nodes.get(d).p);
    const bound = (doc) => {
      const p = this.nodes.get(doc).p;
      return (Math.min(...goals.map((q) => metres(p, q))) / 1000 / FASTEST) * 60;
    };

    const SINK = -1;
    const key = (doc, line) => doc * 1024 + (line + 1);
    const best = new Map();
    const prev = new Map();
    const heap = new Heap();
    for (const s of sources) {
      const k = key(s.doc, -1);
      if (s.minutes < (best.get(k) ?? Infinity)) {
        best.set(k, s.minutes);
        heap.push([s.minutes + bound(s.doc), s.minutes, s.doc, -1]);
      }
    }
    let expanded = 0;
    let found = false;
    while (heap.size) {
      const [, g, doc, line] = heap.pop();
      if (doc === SINK) { found = true; break; }
      const k = key(doc, line);
      if (g > (best.get(k) ?? Infinity)) continue;
      // Leaving here, off a train (not from the platform it started on, or
      // after a walk between stations): the target's minutes, and nothing more.
      if (egress.has(doc) && line !== -1) {
        const ng = g + egress.get(doc);
        if (ng < (best.get(SINK) ?? Infinity)) {
          best.set(SINK, ng);
          prev.set(SINK, { k, how: { leave: true } });
          heap.push([ng, ng, SINK, -1]);
        }
      }
      if ((best.get(SINK) ?? Infinity) <= g + bound(doc)) continue;
      expanded++;
      const here = this.nodes.get(doc);
      // Neighbours' payloads, a round for all of them, before they are bounded.
      await this.load([...here.e.map((e) => e[1]), ...here.w.map((w) => w[0])]);
      const relax = (nd, nl, cost, how) => {
        const nk = key(nd, nl);
        const ng = g + cost;
        if (ng < (best.get(nk) ?? Infinity)) {
          best.set(nk, ng);
          prev.set(nk, { k, how });
          heap.push([ng + bound(nd), ng, nd, nl]);
        }
      };
      for (const [l, nd, m, tenths] of here.e) {
        // Boarding from the platform is free; changing from another line is not.
        const change = line === -1 || line === l ? 0 : transfer;
        relax(nd, l, change + tenths / 10, { ride: l, m });
      }
      for (const [nd, m] of here.w) relax(nd, -1, (m * WALK_DETOUR) / WALK_PER_MIN + transfer, { walk: m });
    }
    if (!found) return { found: false, expanded, stats: { ...this.stats } };

    // The path, from the goal back, then grouped into legs.
    const last = prev.get(SINK).k;
    const steps = [];
    let k = last;
    for (; prev.has(k); k = prev.get(k).k) steps.push({ k, ...prev.get(k).how });
    steps.reverse();
    const docAt = (k) => Math.floor(k / 1024);
    const from = docAt(k);
    const legs = [];
    let at = from;
    for (const s of steps) {
      const doc = docAt(s.k);
      const tail = legs[legs.length - 1];
      if (s.ride !== undefined) {
        if (tail && tail.line === s.ride) {
          tail.stations.push(doc);
          tail.metres += s.m;
        } else {
          legs.push({ line: s.ride, stations: [at, doc], metres: s.m });
        }
      } else {
        legs.push({ walk: true, stations: [at, doc], metres: s.walk });
      }
      at = doc;
    }
    const named = (doc) => { const n = this.nodes.get(doc); return { code: n.c, name: n.n, point: n.p }; };
    return {
      found: true,
      minutes: Math.round(best.get(SINK)),
      minutesExact: best.get(SINK),
      boardAt: named(from),
      leaveAt: named(docAt(last)),
      transfers: Math.max(0, legs.filter((l) => !l.walk).length - 1),
      legs: legs.map((l) => ({
        ...(l.walk ? { walk: true } : { line: this.lines[l.line] }),
        metres: Math.round(l.metres),
        stations: l.stations.map(named),
      })),
      expanded,
      blocksRead: this.blocks.size,
      stats: { ...this.stats },
    };
  }
}
