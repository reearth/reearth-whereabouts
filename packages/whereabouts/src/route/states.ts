// The states a drive search over the hierarchy (drive-ch.ts) has met, each
// with the least time it has been reached in and the move that reached it.
// Internal.
//
// A long drive meets hundreds of thousands of states: as strings in Maps,
// with an object for each move, they held 60 MB and more of a Worker's
// 128 MB (a drive of 440 km from 房総 to 岐阜, searched again with its radii
// tripled). Here a state is a number, and what is kept of it is in typed
// arrays by that number: tens of bytes a state.

import { KeyMap } from "./shared.ts";

/** A state's parts: its key, the segment it came by where a rule is about
 * its vertex (else 0), the key it came from (else -1), the longer rules it
 * is part way along, written out ("" for none), and its phase. */
export class States {
  /** How many states there are; they are numbered from 0. */
  size = 0;
  private capacity: number;
  key: Float64Array;
  private seg: Float64Array;
  private back: Float64Array;
  private phase: Uint8Array;
  /** The rules a state is part way along, where it is along any. */
  private along = new Map<number, string>();
  /** The first state of a key, and the next of the same key after each. */
  private first = new KeyMap(1024);
  private next: Int32Array;
  /** The least time a state has been reached in, Infinity until it is. */
  best: Float64Array;
  /** The move that reached it in that time: the state it came from (-1
   * for none; its key is the key the move left), the decimetres and segment
   * driven, the hierarchy's unpack document and id of the edge (-1 for a
   * drive edge), the level of the state, and whether it was a change of
   * level. */
  prev: Int32Array;
  prevDm: Float64Array;
  prevSeg: Float64Array;
  prevDoc: Int32Array;
  prevId: Float64Array;
  prevLevel: Uint8Array;
  prevChange: Uint8Array;
  /** What the move's weight adds to its time driven (off motorways, on a road weighed). */
  prevExtra: Float64Array;

  constructor(capacity = 4096) {
    this.capacity = capacity;
    this.key = new Float64Array(capacity);
    this.seg = new Float64Array(capacity);
    this.back = new Float64Array(capacity);
    this.phase = new Uint8Array(capacity);
    this.next = new Int32Array(capacity);
    this.best = new Float64Array(capacity);
    this.prev = new Int32Array(capacity);
    this.prevDm = new Float64Array(capacity);
    this.prevSeg = new Float64Array(capacity);
    this.prevDoc = new Int32Array(capacity);
    this.prevId = new Float64Array(capacity);
    this.prevLevel = new Uint8Array(capacity);
    this.prevChange = new Uint8Array(capacity);
    this.prevExtra = new Float64Array(capacity);
  }

  /** The state of these parts, or -1 if none has been met. */
  find(key: number, seg: number, back: number, along: string, phase: number): number {
    for (let id = this.first.find(key); id >= 0; id = this.next[id]) {
      if (this.seg[id] === seg && this.back[id] === back && this.phase[id] === phase && (this.along.get(id) ?? "") === along) return id;
    }
    return -1;
  }

  /** The state of these parts, made if none has been met: not reached yet. */
  make(key: number, seg: number, back: number, along: string, phase: number): number {
    const known = this.find(key, seg, back, along, phase);
    if (known >= 0) return known;
    if (this.size === this.capacity) this.grow();
    const id = this.size++;
    this.key[id] = key;
    this.seg[id] = seg;
    this.back[id] = back;
    this.phase[id] = phase;
    if (along) this.along.set(id, along);
    this.best[id] = Infinity;
    this.prev[id] = -1;
    this.next[id] = this.first.find(key);
    this.first.set(key, id);
    return id;
  }

  private grow(): void {
    // By half again: a state is some 80 bytes, and a long drive meets 150,000.
    const n = Math.ceil(this.capacity * 1.5);
    const more = <T extends Float64Array | Int32Array | Uint8Array>(a: T): T => {
      const b = new (a.constructor as new (n: number) => T)(n);
      b.set(a);
      return b;
    };
    this.key = more(this.key);
    this.seg = more(this.seg);
    this.back = more(this.back);
    this.phase = more(this.phase);
    this.next = more(this.next);
    this.best = more(this.best);
    this.prev = more(this.prev);
    this.prevDm = more(this.prevDm);
    this.prevSeg = more(this.prevSeg);
    this.prevDoc = more(this.prevDoc);
    this.prevId = more(this.prevId);
    this.prevLevel = more(this.prevLevel);
    this.prevChange = more(this.prevChange);
    this.prevExtra = more(this.prevExtra);
    this.capacity = n;
  }
}
