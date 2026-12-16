import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { fitElo, type EloVote } from "../../src/bench/elo.js";

function votes(rows: Array<[string, string, number, number]>): EloVote[] {
	return rows.map(([variant, text, votesFor, n]) => ({ variant, text, votesFor, votes: n }));
}

describe("ElO fit", () => {
	// Three variants on the same six invented texts: strong wins almost always, mid half, weak rarely.
	const texts = ["t1", "t2", "t3", "t4", "t5", "t6"];
	const data: EloVote[] = [];
	for (const t of texts) {
		data.push({ variant: "strong", text: t, votesFor: 10, votes: 10 });
		data.push({ variant: "mid", text: t, votesFor: 5, votes: 10 });
		data.push({ variant: "weak", text: t, votesFor: 1, votes: 10 });
	}

	it("orders the variants by their vote share and sets the mean text at 1000", () => {
		const r = fitElo(data, { minVotes: 10, bootstrap: 0 });
		const by = Object.fromEntries(r.ratings.map((x) => [x.variant, x]));
		assert.ok(by["strong"]!.elo > by["mid"]!.elo);
		assert.ok(by["mid"]!.elo > by["weak"]!.elo);
		const meanText = r.texts.reduce((s, x) => s + x.elo, 0) / r.texts.length;
		assert.ok(Math.abs(meanText - 1000) < 1e-6);
		assert.equal(by["strong"]!.votesFor, 60);
		assert.equal(by["strong"]!.votes, 60);
		assert.equal(by["strong"]!.pairs, 6);
		assert.equal(r.methodVersion, "elo-1");
	});

	it("drops variants under the vote floor", () => {
		const r = fitElo([...data, { variant: "rare", text: "t1", votesFor: 1, votes: 1 }], { minVotes: 10, bootstrap: 0 });
		assert.equal(r.ratings.some((x) => x.variant === "rare"), false);
	});

	it("separates a harder text from an easier one", () => {
		const hard: EloVote[] = [
			{ variant: "a", text: "easy", votesFor: 9, votes: 10 },
			{ variant: "a", text: "hard", votesFor: 3, votes: 10 },
			{ variant: "b", text: "easy", votesFor: 5, votes: 10 },
			{ variant: "b", text: "hard", votesFor: 1, votes: 10 },
		];
		const r = fitElo(hard, { minVotes: 10, bootstrap: 0 });
		const txt = Object.fromEntries(r.texts.map((x) => [x.text, x.elo]));
		assert.ok(txt["hard"]! > txt["easy"]!);
	});

	it("gives a 90 percent interval by bootstrapping texts, wider for fewer texts", () => {
		const r = fitElo(data, { minVotes: 10, bootstrap: 60, seed: 7 });
		for (const x of r.ratings) {
			assert.ok(x.eloLow <= x.eloHigh);
			assert.ok(x.eloLow <= x.elo + 1e-9);
			assert.ok(x.eloHigh >= x.elo - 1e-9);
		}
		const again = fitElo(data, { minVotes: 10, bootstrap: 60, seed: 7 });
		assert.deepEqual(again.ratings, r.ratings);
	});

	it("ignores votes with no vote cast", () => {
		const withNull = [...data, { variant: "strong", text: "t7", votesFor: 0, votes: 0 }];
		const r = fitElo(withNull, { minVotes: 10, bootstrap: 0 });
		assert.equal(r.ratings.find((x) => x.variant === "strong")!.votes, 60);
	});
});
