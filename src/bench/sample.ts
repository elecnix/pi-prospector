import { sha256Hex } from "./hash.js";
import type { CorpusRow } from "./types.js";

export type Half = "pass" | "fail";
export interface ChosenText {
	row: CorpusRow;
	half: Half;
	orderHash: string;
}

export interface Selection {
	chosen: ChosenText[];
}

export interface SampleOptions {
	seed: string;
	/** Vale status of a text, computed lazily so a large corpus is not checked in full. */
	status: (row: CorpusRow) => Half | Promise<Half>;
	perHalf?: number;
}

const PRIMARY_KINDS = ["card", "document", "pr_body"] as const;
const SMALL_KINDS = ["commit_message", "slack_message"] as const;

function quotaKind(kind: string): string {
	return (SMALL_KINDS as readonly string[]).includes(kind) ? "small" : kind;
}

function band(chars: number): number {
	return chars < 200 ? 0 : chars < 1000 ? 1 : 2;
}

/**
 * Pick a fixed sample from the owner-directed corpus. Eligibility needs audience
 * `person`, no code blocks and at least 60 characters. Within each half (8 texts
 * that pass Vale and 8 that fail), the selection takes two of card, document,
 * pr_body and a small kind, preferring the length band not yet used for that
 * kind. Hash order seeded by `seed` makes the choice deterministic and public.
 */
export async function selectSample(rows: readonly CorpusRow[], opts: SampleOptions): Promise<Selection> {
	const perHalf = opts.perHalf ?? 8;
	const ordered = rows
		.filter((r) => r.audience === "person" && r.code_blocks === 0 && r.raw_chars >= 60 && Number.isFinite(r.raw_chars))
		.map((row) => ({ row, orderHash: sha256Hex(`${opts.seed}:${row.text_hash}:${row.text_id}`) }))
		.sort((a, b) => (a.orderHash < b.orderHash ? -1 : a.orderHash > b.orderHash ? 1 : 0));
	const statusCache = new Map<string, Half>();
	const statusOf = async (row: CorpusRow): Promise<Half> => {
		const hit = statusCache.get(row.text_id);
		if (hit) return hit;
		const half = await opts.status(row);
		statusCache.set(row.text_id, half);
		return half;
	};
	const eligible = ordered as Array<{ row: CorpusRow; orderHash: string; half?: Half }>;
	const chosen: ChosenText[] = [];
	const taken = new Set<string>();
	const quotas: Array<{ match: string[]; n: number }> = [
		...PRIMARY_KINDS.map((k) => ({ match: [k], n: 2 })),
		{ match: [...SMALL_KINDS], n: 2 },
	];
	for (const half of ["pass", "fail"] as const) {
		const takenInHalf: ChosenText[] = [];
		// The pool of this half, filled in hash order as texts of the wanted half turn up.
		let cursor = 0;
		const pool: ChosenText[] = [];
		const extend = async (want: number): Promise<void> => {
			while (pool.length < want && cursor < eligible.length) {
				const e = eligible[cursor++]!;
				if (taken.has(e.row.text_id)) continue;
				if ((await statusOf(e.row)) === half) pool.push({ row: e.row, half, orderHash: e.orderHash });
			}
		};
		const take = (pick: ChosenText) => {
			taken.add(pick.row.text_id);
			takenInHalf.push(pick);
		};
		for (const q of quotas) {
			const usedBands = new Set<number>();
			let remaining = q.n;
			while (remaining > 0 && takenInHalf.length < perHalf) {
				let pick: ChosenText | undefined;
				for (;;) {
					const candidates = pool.filter((c) => !taken.has(c.row.text_id) && q.match.includes(c.row.kind));
					const fresh = candidates.filter((c) => !usedBands.has(band(c.row.raw_chars)));
					pick = fresh[0] ?? candidates[0];
					if (pick || cursor >= eligible.length) break;
					await extend(pool.length + 1);
				}
				if (!pick) break;
				take(pick);
				usedBands.add(band(pick.row.raw_chars));
				remaining--;
			}
		}
		let need = perHalf - takenInHalf.length;
		while (need > 0) {
			let pick = pool.find((c) => !taken.has(c.row.text_id));
			while (!pick && cursor < eligible.length) {
				await extend(pool.length + 1);
				pick = pool.find((c) => !taken.has(c.row.text_id));
			}
			if (!pick) break;
			take(pick);
			need--;
		}
		chosen.push(...takenInHalf);
	}
	return { chosen };
}
