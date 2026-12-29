/**
 * The same random numbers as NumPy 2.2.6, so one seed gives one recording in
 * Python and in the browser. Covers exactly what tools/generate_scenario.py
 * uses: SeedSequence(seed).spawn(n), PCG64 and Generator.normal.
 *
 * Ported from NumPy (BSD license, in ziggurat.ts) and from two MIT-licensed
 * parts of it: SeedSequence, Copyright (c) 2015 Melissa E. O'Neill and
 * Copyright (c) 2019 NumPy Developers; and PCG64, Copyright (c) 2014
 * Melissa O'Neill. The MIT license text:
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in
 * all copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
import { FI, KI, TAIL_START, TAIL_START_INVERSE, WI } from "./ziggurat.ts";

const POOL_SIZE = 4;

/**
 * SeedSequence(seed, spawn_key=(child,)).generate_state(8, uint32).
 * A seed below 2^53 fills at most two 32-bit words, lowest first. NumPy pads
 * the seed to the pool size before appending the spawn key.
 */
export function spawnedSeedWords(seed: number, child: number): Uint32Array {
  if (!Number.isSafeInteger(seed) || seed < 0) {
    throw new Error("Seed must be a whole number from 0 to 9007199254740991.");
  }
  const entropy = [seed >>> 0, Math.floor(seed / 2 ** 32), 0, 0, child];
  const pool = new Uint32Array(POOL_SIZE);

  let hash = 0x43b0d7e5;
  const hashMix = (word: number): number => {
    let value = word ^ hash;
    hash = Math.imul(hash, 0x931e8875);
    value = Math.imul(value, hash);
    return value ^ (value >>> 16);
  };
  const mix = (x: number, y: number): number => {
    const value = Math.imul(0xca01f9dd, x) - Math.imul(0x4973f715, y);
    return value ^ ((value >>> 0) >>> 16);
  };

  for (let i = 0; i < POOL_SIZE; ++i) pool[i] = hashMix(entropy[i]!);
  // Mix every pool word into every other, so late bits reach early ones.
  for (let from = 0; from < POOL_SIZE; ++from) {
    for (let to = 0; to < POOL_SIZE; ++to) {
      if (from !== to) pool[to] = mix(pool[to]!, hashMix(pool[from]!));
    }
  }
  for (let i = POOL_SIZE; i < entropy.length; ++i) {
    for (let to = 0; to < POOL_SIZE; ++to) pool[to] = mix(pool[to]!, hashMix(entropy[i]!));
  }

  const words = new Uint32Array(8);
  let outHash = 0x8b51f9dd;
  for (let i = 0; i < words.length; ++i) {
    let value = pool[i % POOL_SIZE]! ^ outHash;
    outHash = Math.imul(outHash, 0x58f38ded);
    value = Math.imul(value, outHash);
    words[i] = value ^ (value >>> 16);
  }
  return words;
}

/** 128-bit values are eight 16-bit digits, lowest first, held in doubles. */
const DIGITS = 8;

/** PCG_DEFAULT_MULTIPLIER_128, 0x2360ed051fc65da44385df649fccf645. */
const MULTIPLIER = [0xf645, 0x9fcc, 0xdf64, 0x4385, 0x5da4, 0x1fc6, 0xed05, 0x2360];

/** Digits of (high << 64) | low, each half given as [low word, high word]. */
function toDigits(low: [number, number], high: [number, number]): Float64Array {
  const digits = new Float64Array(DIGITS);
  [low[0], low[1], high[0], high[1]].forEach((word, i) => {
    digits[2 * i] = word & 0xffff;
    digits[2 * i + 1] = word >>> 16;
  });
  return digits;
}

/** PCG64 (pcg_setseq_128, XSL-RR output) with NumPy's ziggurat normals. */
export class NormalStream {
  private state = new Float64Array(DIGITS);
  private scratch = new Float64Array(DIGITS);
  private readonly increment: Float64Array;
  /** The latest 64-bit output as two unsigned 32-bit words. */
  private high = 0;
  private low = 0;

  /** Same stream as PCG64(SeedSequence(seed).spawn(child + 1)[child]). */
  constructor(seed: number, child: number) {
    const w = spawnedSeedWords(seed, child);
    // NumPy reads the words as four uint64: state high, low, stream high, low.
    const start = toDigits([w[2]!, w[3]!], [w[0]!, w[1]!]);
    this.increment = toDigits([w[6]!, w[7]!], [w[4]!, w[5]!]);
    // increment = (stream << 1) | 1, always odd.
    let carry = 1;
    for (let i = 0; i < DIGITS; ++i) {
      const value = this.increment[i]! * 2 + carry;
      this.increment[i] = value & 0xffff;
      carry = value >>> 16;
    }
    this.step();
    carry = 0;
    for (let i = 0; i < DIGITS; ++i) {
      const value = this.state[i]! + start[i]! + carry;
      this.state[i] = value & 0xffff;
      carry = value >>> 16;
    }
    this.step();
  }

  /** state = state * MULTIPLIER + increment, modulo 2^128. */
  private step(): void {
    const { state, scratch, increment } = this;
    let carry = 0;
    for (let column = 0; column < DIGITS; ++column) {
      // At most eight 32-bit products plus a carry, well below 2^53.
      let sum = carry + increment[column]!;
      for (let i = 0; i <= column; ++i) sum += state[i]! * MULTIPLIER[column - i]!;
      carry = Math.floor(sum / 65536);
      scratch[column] = sum - carry * 65536;
    }
    this.state = scratch;
    this.scratch = state;
  }

  /** Advances and leaves the next uint64 in high and low. */
  private next(): void {
    this.step();
    const s = this.state;
    const low = (s[0]! + s[1]! * 65536) ^ (s[4]! + s[5]! * 65536);
    const high = (s[2]! + s[3]! * 65536) ^ (s[6]! + s[7]! * 65536);
    // Rotate right by the top six bits of the state.
    const turn = s[7]! >>> 10;
    const bits = turn & 31;
    const a = turn & 32 ? high : low;
    const b = turn & 32 ? low : high;
    // JavaScript shifts use the count modulo 32, so zero needs its own case.
    this.low = (bits ? (a >>> bits) | (b << (32 - bits)) : a) >>> 0;
    this.high = (bits ? (b >>> bits) | (a << (32 - bits)) : b) >>> 0;
  }

  /** Uniform on [0, 1) with 53 random bits. */
  private uniform(): number {
    this.next();
    return (this.high * 2 ** 21 + (this.low >>> 11)) * 2 ** -53;
  }

  /** One standard normal draw: random_standard_normal in distributions.c. */
  standardNormal(): number {
    for (;;) {
      this.next();
      const layer = this.low & 0xff;
      const negative = (this.low & 0x100) !== 0;
      // Bits 9 to 60 of the draw, an integer below 2^52.
      const magnitude = (this.high & 0x1fffffff) * 2 ** 23 + (this.low >>> 9);
      const x = magnitude * WI[layer]! * (negative ? -1 : 1);
      if (magnitude < KI[layer]!) return x;
      if (layer === 0) {
        const tailNegative = (this.low & 0x20000) !== 0;
        for (;;) {
          const xx = -TAIL_START_INVERSE * Math.log1p(-this.uniform());
          const yy = -Math.log1p(-this.uniform());
          if (yy + yy > xx * xx) return tailNegative ? -(TAIL_START + xx) : TAIL_START + xx;
        }
      }
      const upper = FI[layer - 1]!;
      const lower = FI[layer]!;
      if ((upper - lower) * this.uniform() + lower < Math.exp(-0.5 * x * x)) return x;
    }
  }
}
