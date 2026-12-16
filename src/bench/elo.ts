import { METHOD_VERSION, type EloVote } from "./types.js";

export interface EloRating {
	variant: string;
	elo: number;
	eloLow: number;
	eloHigh: number;
	votesFor: number;
	votes: number;
	pairs: number;
}

export interface EloTextRating {
	text: string;
	elo: number;
}

export interface EloResult {
	methodVersion: string;
	ratings: EloRating[];
	texts: EloTextRating[];
	params: { minVotes: number; C: number; bootstrap: number; seed: number; K: number };
}

const K = 400 / Math.log(10);

function sigmoid(x: number): number {
	if (x >= 0) return 1 / (1 + Math.exp(-x));
	const e = Math.exp(x);
	return e / (1 + e);
}

/** Solve A x = b by Gaussian elimination with partial pivoting. */
function solve(A: number[][], b: number[]): number[] {
	const n = b.length;
	const M = A.map((row, i) => [...row, b[i]!]);
	for (let col = 0; col < n; col++) {
		let pivot = col;
		for (let r = col + 1; r < n; r++) if (Math.abs(M[r]![col]!) > Math.abs(M[pivot]![col]!)) pivot = r;
		const t = M[col]!;
		M[col] = M[pivot]!;
		M[pivot] = t;
		const d = M[col]![col]!;
		if (Math.abs(d) < 1e-12) continue;
		for (let r = 0; r < n; r++) {
			if (r === col) continue;
			const f = M[r]![col]! / d;
			if (f === 0) continue;
			for (let c = col; c <= n; c++) M[r]![c] = M[r]![c]! - f * M[col]![c]!;
		}
	}
	return M.map((row, i) => (Math.abs(row[i]!) < 1e-12 ? 0 : row[n]! / row[i]!));
}

/** Weighted logistic fit with an L2 penalty 1/(2C), Newton-Raphson. Returns coefficients [variants…, texts…]. */
function fitBinary(X: number[][], y: number[], w: number[], dims: number, C: number): number[] {
	const beta = new Array<number>(dims).fill(0);
	for (let iter = 0; iter < 100; iter++) {
		const grad = new Array<number>(dims).fill(0);
		const H = Array.from({ length: dims }, () => new Array<number>(dims).fill(0));
		for (let i = 0; i < X.length; i++) {
			const x = X[i]!;
			let z = 0;
			for (let d = 0; d < dims; d++) z += x[d]! * beta[d]!;
			const p = sigmoid(z);
			const sw = w[i]!;
			const g = sw * (y[i]! - p);
			const h = sw * p * (1 - p);
			for (let d = 0; d < dims; d++) {
				if (x[d] === 0) continue;
				grad[d] = grad[d]! + g * x[d]!;
				for (let e = 0; e < dims; e++) if (x[e] !== 0) H[d]![e] = H[d]![e]! + h * x[d]! * x[e]!;
			}
		}
		// Ridge penalty on every coefficient.
		const ridge = 1 / C;
		for (let d = 0; d < dims; d++) {
			grad[d] = grad[d]! - beta[d]! * ridge;
			H[d]![d] = H[d]![d]! + ridge;
		}
		const step = solve(H, grad);
		let maxStep = 0;
		for (let d = 0; d < dims; d++) {
			beta[d] = beta[d]! + step[d]!;
			maxStep = Math.max(maxStep, Math.abs(step[d]!));
		}
		if (maxStep < 1e-8) break;
	}
	return beta;
}

function mulberry32(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

function percentile(sorted: number[], p: number): number {
	if (sorted.length === 0) return NaN;
	const idx = (sorted.length - 1) * p;
	const lo = Math.floor(idx);
	const hi = Math.ceil(idx);
	return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (idx - lo);
}

function fitOnce(variants: string[], texts: string[], votes: EloVote[], C: number): number[] {
	const K0 = variants.length;
	const T0 = texts.length;
	const dims = K0 + T0;
	const X: number[][] = [];
	const y: number[] = [];
	const w: number[] = [];
	for (const v of votes) {
		const vi = variants.indexOf(v.variant);
		const ti = texts.indexOf(v.text);
		if (vi < 0 || ti < 0) continue;
		if (v.votesFor > 0) {
			const row = new Array<number>(dims).fill(0);
			row[vi] = 1;
			row[K0 + ti] = -1;
			X.push(row);
			y.push(1);
			w.push(v.votesFor);
		}
		if (v.votes - v.votesFor > 0) {
			const row = new Array<number>(dims).fill(0);
			row[vi] = 1;
			row[K0 + ti] = -1;
			X.push(row);
			y.push(0);
			w.push(v.votes - v.votesFor);
		}
	}
	return fitBinary(X, y, w, dims, C);
}

/**
 * Bradley-Terry fit with one rating per variant and one difficulty per original
 * text. The mean text rating is 1000. Intervals come from resampling texts with
 * replacement (300 refits by default), holding out the middle 90 percent.
 */
export function fitElo(input: EloVote[], options: { minVotes?: number; C?: number; bootstrap?: number; seed?: number } = {}): EloResult {
	const minVotes = options.minVotes ?? 60;
	const C = options.C ?? 10;
	const bootstrap = options.bootstrap ?? 300;
	const seed = options.seed ?? 7;
	const totals = new Map<string, { votesFor: number; votes: number; pairs: number }>();
	for (const v of input) {
		if (v.votes <= 0) continue;
		const t = totals.get(v.variant) ?? { votesFor: 0, votes: 0, pairs: 0 };
		t.votesFor += v.votesFor;
		t.votes += v.votes;
		t.pairs += 1;
		totals.set(v.variant, t);
	}
	const variants = [...totals.entries()]
		.filter(([, t]) => t.votes >= minVotes)
		.map(([name]) => name)
		.sort();
	const kept = input.filter((v) => v.votes > 0 && variants.includes(v.variant));
	const texts = [...new Set(kept.map((v) => v.text))].sort();
	const coef = fitOnce(variants, texts, kept, C);
	const textCoefs = coef.slice(variants.length);
	const meanText = textCoefs.reduce((s, c) => s + c, 0) / Math.max(1, textCoefs.length);
	const eloOf = (variantIdx: number, meanT: number, c: number[]) => 1000 + K * (c[variantIdx]! - meanT);

	const lo: number[][] = variants.map(() => []);
	const hi: number[][] = variants.map(() => []);
	if (bootstrap > 0) {
		const rng = mulberry32(seed);
		for (let b = 0; b < bootstrap; b++) {
			const sampled: string[] = [];
			for (let i = 0; i < texts.length; i++) sampled.push(texts[Math.floor(rng() * texts.length)]!);
			// Map each resampled text slot back to the votes of the text it drew.
			const byText = new Map<string, EloVote[]>();
			for (const v of kept) {
				const arr = byText.get(v.text) ?? [];
				arr.push(v);
				byText.set(v.text, arr);
			}
			const pseudo: EloVote[] = [];
			const seenTexts: string[] = [];
			for (const t of sampled) {
				const name = `b${seenTexts.length}:${t}`;
				seenTexts.push(name);
				for (const v of byText.get(t) ?? []) pseudo.push({ ...v, text: name });
			}
			const cb = fitOnce(variants, seenTexts, pseudo, C);
			const tcb = cb.slice(variants.length);
			const mt = tcb.reduce((s, x) => s + x, 0) / Math.max(1, tcb.length);
			for (let i = 0; i < variants.length; i++) lo[i]!.push(eloOf(i, mt, cb));
		}
	}

	const ratings: EloRating[] = variants
		.map((variant, i) => {
			const t = totals.get(variant)!;
			const elo = eloOf(i, meanText, coef);
			const lows = [...(lo[i] ?? [])].sort((a, b) => a - b);
			return {
				variant,
				elo: Math.round(elo),
				eloLow: bootstrap > 0 ? Math.round(percentile(lows, 0.05)) : Math.round(elo),
				eloHigh: bootstrap > 0 ? Math.round(percentile(lows, 0.95)) : Math.round(elo),
				votesFor: t.votesFor,
				votes: t.votes,
				pairs: t.pairs,
			};
		})
		.sort((a, b) => b.elo - a.elo);
	const textRatings: EloTextRating[] = texts.map((text, i) => ({ text, elo: Math.round(1000 + K * (textCoefs[i]! - meanText)) })).sort((a, b) => b.elo - a.elo);
	return { methodVersion: METHOD_VERSION, ratings, texts: textRatings, params: { minVotes, C, bootstrap, seed, K } };
}
