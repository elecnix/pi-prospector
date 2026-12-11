import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { keywordTerms, MIN_TERM_LENGTH, MAX_TERM_LENGTH } from "../../src/keywords/tokenize.js";

/** The terms a text yields, sorted, so a test names the set and not an order. */
const terms = (text: string): string[] => [...keywordTerms(text).keys()].sort();

describe("keywordTerms: tokens", () => {
	it("lowercases, splits on every non-alphanumeric character, and counts repeats", () => {
		const t = keywordTerms("Lexicon lexicon LEXICON, frustration; lexicon-term (frustration)");
		assert.equal(t.get("lexicon"), 4);
		assert.equal(t.get("frustration"), 2);
		assert.equal(t.get("term"), 1);
	});

	it("folds diacritics, so an accented and a bare spelling are one term", () => {
		assert.deepEqual(terms("déjà vu résumé"), ["deja", "resume"].sort());
		assert.equal(keywordTerms("écran ecran").get("ecran"), 2);
	});

	it("keeps identifiers that mix letters and digits", () => {
		assert.deepEqual(terms("fts5 bm25 utf8"), ["bm25", "fts5", "utf8"]);
	});

	it("splits snake_case and kebab-case into their words", () => {
		assert.deepEqual(terms("session_id prospect-search"), ["id", "prospect", "search", "session"].filter((w) => w.length >= MIN_TERM_LENGTH));
	});

	it("returns an empty map for empty and symbol-only text", () => {
		assert.equal(keywordTerms("").size, 0);
		assert.equal(keywordTerms("!!! ... ---").size, 0);
	});
});

describe("keywordTerms: noise rules", () => {
	it(`drops tokens shorter than ${MIN_TERM_LENGTH} characters`, () => {
		assert.deepEqual(terms("go to db id ok cat"), ["cat"]);
	});

	it(`drops tokens longer than ${MAX_TERM_LENGTH} characters, such as a base64 blob`, () => {
		const blob = "a".repeat(MAX_TERM_LENGTH + 1);
		assert.deepEqual(terms(`${blob} ${"b".repeat(MAX_TERM_LENGTH)}`), ["b".repeat(MAX_TERM_LENGTH)]);
	});

	it("drops pure numbers and keeps a word that carries one", () => {
		assert.deepEqual(terms("12345 2026 v2 python3"), ["python3"].sort());
	});

	it("drops numerals of every script, not only ASCII digits", () => {
		assert.deepEqual(terms("١٢٣٤ ४५६७ ２０２６ ⅷⅷⅷ word"), ["word"]);
	});

	it("drops a git hash in short and full form, and a long hex digest", () => {
		assert.deepEqual(terms("9ef724c 9ef724c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f6a7 deadbeef00"), []);
	});

	it("keeps a word that happens to be spelled with hex letters only", () => {
		assert.deepEqual(terms("defaced effaced decade"), ["decade", "defaced", "effaced"]);
	});

	it("drops a UUID in every case", () => {
		assert.deepEqual(terms("id 123e4567-e89b-12d3-a456-426614174000 and 123E4567-E89B-12D3-A456-426614174000 done"), ["and", "done"]);
	});

	it("drops an absolute path", () => {
		assert.deepEqual(terms("see /Users/nicolas/Source/pi-prospector/main now"), ["now", "see"]);
	});

	it("drops a relative path with a leading dot, two dots, or a tilde", () => {
		assert.deepEqual(terms("open ./src/db/schema.ts and ../tests/helpers.ts and ~/notes/todo.md"), ["and", "open"]);
	});

	it("drops a bare multi-segment path and a single-segment path to a file", () => {
		assert.deepEqual(terms("src/db/queries and src/schema.ts"), ["and"]);
	});

	it("drops a URL, scheme and host included", () => {
		assert.deepEqual(terms("read https://github.com/elecnix/pi-prospector/issues/400 first"), ["first", "read"]);
	});

	it("drops a path whose segments carry accents, in every path form, and leaves no fragment of it", () => {
		assert.deepEqual(terms("see ~/Documents/résumé.pdf now"), ["now", "see"]);
		assert.deepEqual(terms("open /Users/josé/Projets/café.md now"), ["now", "open"]);
		assert.deepEqual(terms("open ./données/résumé.ts now"), ["now", "open"]);
		assert.deepEqual(terms("open dossier/résumé.txt now"), ["now", "open"]);
		assert.deepEqual(terms("open https://exemple.fr/café/menu?q=thé now"), ["now", "open"]);
	});

	it("drops a path written in another script", () => {
		assert.deepEqual(terms("open /home/пользователь/файл.txt now"), ["now", "open"]);
		assert.deepEqual(terms("open ~/文档/报告.pdf now"), ["now", "open"]);
	});

	it("keeps a word whole when its script writes vowels or tone as combining marks", () => {
		assert.deepEqual(terms("किताब नमस्ते"), ["किताब", "नमस्ते"].sort());
		assert.deepEqual(terms("كِتَاب"), ["كِتَاب"]);
		assert.deepEqual(terms("שָׁלוֹם"), ["שָׁלוֹם"]);
	});

	it("drops a path whose segments are written with combining marks", () => {
		assert.deepEqual(terms("open /home/user/किताब/नमस्ते.txt now"), ["now", "open"]);
	});

	it("keeps both words of a one-slash pair and a slash command's name", () => {
		assert.deepEqual(terms("and/or then /prospect-sync"), ["and", "prospect", "sync", "then"]);
	});
});
