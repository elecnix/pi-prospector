import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { isStopword } from "../../src/keywords/stopwords.js";
import { keywordScore, rankKeywords, MAX_KEYWORDS, DEFAULT_KEYWORDS } from "../../src/keywords/score.js";

describe("isStopword", () => {
	it("recognises English function words", () => {
		for (const w of ["the", "and", "with", "would", "because"]) assert.ok(isStopword(w), w);
	});

	it("recognises French function words, with and without their accents", () => {
		for (const w of ["pour", "avec", "dans", "etre", "ete", "deja", "tres", "cette"]) assert.ok(isStopword(w), w);
	});

	it("recognises the French auxiliaries in every common form, so a session that repeats them does not rank them", () => {
		for (const w of ["avait", "avaient", "avons", "avez", "ont", "aux", "soit", "soient", "suis", "serait", "aurait", "etais", "fut"]) assert.ok(isStopword(w), w);
	});

	it("recognises the whole present, imperfect, future, conditional and subjunctive of avoir and etre", () => {
		const avoir = "avons avez ont avais avait avions aviez avaient aurai auras aura aurons aurez auront aurais aurait aurions auriez auraient aie aies ait ayons ayez aient ayant eut eurent";
		const etre = "suis sommes etes sont etais etait etions etiez etaient serai seras sera serons serez seront serais serait serions seriez seraient sois soit soyons soyez soient fus fut fumes futes furent etant";
		for (const w of `${avoir} ${etre}`.split(" ")) assert.ok(isStopword(w), w);
	});

	it("leaves out a French function word that is also an English content word, so a session about cars can rank car", () => {
		for (const w of ["car", "son", "ton", "par", "sans"]) assert.ok(!isStopword(w), w);
	});

	it("keeps content words, identifiers and a word that is a stopword in neither language", () => {
		for (const w of ["lexicon", "frustration", "bm25", "sqlite", "analyzer", "prospect"]) assert.ok(!isStopword(w), w);
	});
});

describe("keywordScore", () => {
	it("grows with term frequency but saturates", () => {
		const s = (tf: number) => keywordScore(tf, 1, 100);
		assert.ok(s(1) < s(2) && s(2) < s(5));
		assert.ok(s(500) - s(50) < 0.1 * s(50), "past a few uses another repetition adds almost nothing");
	});

	it("falls as more sessions contain the term", () => {
		assert.ok(keywordScore(3, 1, 100) > keywordScore(3, 10, 100));
		assert.ok(keywordScore(3, 10, 100) > keywordScore(3, 100, 100));
	});

	it("is positive even for a term every session contains", () => {
		assert.ok(keywordScore(3, 100, 100) > 0);
	});

	it("treats a session count below the term's own as the term's own, so the score stays finite and positive", () => {
		assert.ok(Number.isFinite(keywordScore(3, 5, 2)) && keywordScore(3, 5, 2) > 0);
	});
});

describe("rankKeywords: a long word seen once", () => {
	const LONG = "abcdefghijklmnop"; // 16 letters
	const rank = (stats: Array<{ term: string; tf: number; sdf: number }>) => rankKeywords(stats, 100, 10);

	it("drops a letters-only term of 16 or more letters seen once in a single session", () => {
		assert.deepEqual(rank([{ term: LONG, tf: 1, sdf: 1 }, { term: "exitonceuploaded", tf: 1, sdf: 1 }, { term: "announcebuildmutation", tf: 1, sdf: 1 }]).keywords, []);
	});

	it("keeps the same term when the session uses it twice", () => {
		assert.deepEqual(rank([{ term: LONG, tf: 2, sdf: 1 }]).keywords.map((k) => k.term), [LONG]);
	});

	it("keeps the same term when a second session holds it", () => {
		assert.deepEqual(rank([{ term: LONG, tf: 1, sdf: 2 }]).keywords.map((k) => k.term), [LONG]);
	});

	it("keeps a term of 15 letters seen once in a single session", () => {
		assert.equal(LONG.slice(1).length, 15);
		assert.deepEqual(rank([{ term: LONG.slice(1), tf: 1, sdf: 1 }]).keywords.map((k) => k.term), [LONG.slice(1)]);
	});

	it("keeps a term of 16 characters that holds a digit", () => {
		assert.deepEqual(rank([{ term: "abcdefghijklmno1", tf: 1, sdf: 1 }]).keywords.length, 1);
	});

	it("does not count the dropped term among the terms considered", () => {
		const r = rank([{ term: LONG, tf: 1, sdf: 1 }, { term: "lexicon", tf: 1, sdf: 1 }]);
		assert.equal(r.terms_considered, 1);
	});
});

describe("rankKeywords", () => {
	const rows = [
		{ term: "common", tf: 40, sdf: 90 },
		{ term: "rare", tf: 4, sdf: 1 },
		{ term: "the", tf: 500, sdf: 100 },
		{ term: "pour", tf: 80, sdf: 100 },
		{ term: "medium", tf: 6, sdf: 12 },
	];

	it("ranks distinctive terms first, and a stopword never appears", () => {
		const r = rankKeywords(rows, 100, 10);
		assert.deepEqual(r.keywords.map((k) => k.term), ["rare", "medium", "common"]);
	});

	it("reports each term's score, tf, and sdf", () => {
		const first = rankKeywords(rows, 100, 10).keywords[0]!;
		assert.equal(first.term, "rare");
		assert.equal(first.tf, 4);
		assert.equal(first.sdf, 1);
		assert.equal(first.score, keywordScore(4, 1, 100));
	});

	it("counts the terms it considered after the noise rules, not the terms it returned", () => {
		const r = rankKeywords(rows, 100, 2);
		assert.equal(r.keywords.length, 2);
		assert.equal(r.terms_considered, 3);
	});

	it("breaks a score tie by term, in the same order every time", () => {
		const tied = [
			{ term: "zeta", tf: 2, sdf: 3 },
			{ term: "alpha", tf: 2, sdf: 3 },
			{ term: "mid", tf: 2, sdf: 3 },
		];
		const a = rankKeywords(tied, 50, 10).keywords.map((k) => k.term);
		const b = rankKeywords([...tied].reverse(), 50, 10).keywords.map((k) => k.term);
		assert.deepEqual(a, ["alpha", "mid", "zeta"]);
		assert.deepEqual(b, a);
	});

	it("caps the limit at the maximum and rejects a limit below one", () => {
		assert.equal(DEFAULT_KEYWORDS, 50);
		assert.equal(MAX_KEYWORDS, 100);
		const many = Array.from({ length: 300 }, (_, i) => ({ term: `term${String(i).padStart(3, "0")}`, tf: 2, sdf: 5 }));
		assert.equal(rankKeywords(many, 50, 1000).keywords.length, MAX_KEYWORDS);
		assert.throws(() => rankKeywords(many, 50, 0), /limit/);
		assert.throws(() => rankKeywords(many, 50, 1.5), /limit/);
	});
});
