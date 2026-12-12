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

describe("keywordTerms: opaque identifiers", () => {
	it("drops a base36 id, with and without a leading digit", () => {
		assert.deepEqual(terms("kwdosywwm88aaaabmsshea 018brw841lgp83afu2dliqrq 0kqu5m8rriuvzgbcyfjj"), []);
	});

	it("drops a base62 id, whatever its case", () => {
		assert.deepEqual(terms("Ab3Xy9Qz1LmN 7Kd2Pq9ZxW4vTn8Rb"), []);
	});

	it("drops a cuid and a cuid2", () => {
		assert.deepEqual(terms("cl9ebq0ho000008lah7a9g2zb tz4a98xxat96iws9zmbrgj3a"), []);
	});

	it("drops a nanoid, and the opaque pieces of one that holds a hyphen or an underscore", () => {
		assert.deepEqual(terms("V1StGXR8Z5jdHi6BmyT3x"), []);
		assert.deepEqual(terms("V1StGXR8_Z5jdHi6B"), []);
	});

	it("drops the short opaque ids of eight and nine characters", () => {
		assert.deepEqual(terms("b0bculp8s b3x37pm8y 012lvdvjnrxj7v9k3hiuu7ag"), []);
	});

	it("keeps an identifier of a word and a short digit suffix, long or short", () => {
		assert.deepEqual(terms("bm25 fts5 sha256 es2022 utf8 k8s gpt4"), ["bm25", "es2022", "fts5", "gpt4", "k8s", "sha256", "utf8"]);
		assert.deepEqual(terms("python312 typescript5 playwright1"), ["playwright1", "python312", "typescript5"]);
	});

	it("keeps a mixed token shorter than eight characters, even an interleaved one", () => {
		assert.deepEqual(terms("x7k2m9q"), ["x7k2m9q"]);
	});
});

describe("keywordTerms: durations and units", () => {
	for (const form of ["8m05s", "11m57s", "1h30m", "414m", "939ms", "54s", "75m", "3m54s", "2mb", "16px"]) {
		it(`drops ${form}`, () => {
			assert.deepEqual(terms(`took ${form} total`), ["took", "total"]);
		});
	}

	it("drops the other units of time, size and length it names", () => {
		for (const form of ["20ns", "5us", "2h", "3d", "2w", "1y", "512kb", "4gb", "2tib", "12pt", "2em", "1rem", "100vh", "3ghz", "1000x", "10x"]) {
			assert.deepEqual(terms(`took ${form} total`), ["took", "total"], form);
		}
	});

	it("keeps a word of three or more letters that merely holds these letters", () => {
		assert.deepEqual(terms("msg mbps pxe hms smh kbd"), ["hms", "kbd", "mbps", "msg", "pxe", "smh"]);
	});

	it("keeps a number-and-letters token whose letters are not a unit", () => {
		assert.deepEqual(terms("2fa 7b 70b 128k"), ["128k", "2fa", "70b"]);
	});
});

describe("keywordTerms: timestamps and clock times", () => {
	it("drops every piece of an ISO timestamp, whatever its zone and precision", () => {
		for (const stamp of ["2026-12-12T05:09:49Z", "2026-07-07T22:29:52.155Z", "2026-12-12T05:09", "2026-12-12 05:09:49", "2026-12-12T05:09:49+02:00", "2026-12-12T05:09:49-0500"]) {
			assert.deepEqual(terms(`started ${stamp} done`), ["done", "started"], stamp);
		}
	});

	it("drops a compact timestamp and the fragments an earlier split left in a stored text", () => {
		assert.deepEqual(terms("backup 20261212T050949Z 20261212t0509 kept"), ["backup", "kept"]);
		for (const fragment of ["15t03", "31t17", "t0709", "t20"]) {
			assert.deepEqual(terms(`at ${fragment} done`), ["done"], fragment);
		}
	});

	it("drops a path or a link that holds a date whole, and leaves no tail behind", () => {
		assert.deepEqual(terms("see https://example.com/reports/2026-12-12/report now"), ["now", "see"]);
		assert.deepEqual(terms("open logs/app-2026-12-12.log now"), ["now", "open"]);
		assert.deepEqual(terms("open ./out/2026-12-12T05:09:49Z/summary.json now"), ["now", "open"]);
	});

	it("drops a clock time and an ordinal, which name no subject", () => {
		for (const form of ["10am", "9pm", "1st", "2nd", "3rd", "4th", "21st"]) {
			assert.deepEqual(terms(`on ${form} done`), ["done"], form);
		}
	});

	it("drops a count of virtual cpus, a unit like the others", () => {
		assert.deepEqual(terms("a 8vcpu box with 2vcpu"), ["box", "with"]);
	});

	it("keeps a word that merely starts like a clock time or an ordinal", () => {
		assert.deepEqual(terms("amplifier stand third tank"), ["amplifier", "stand", "tank", "third"]);
	});
});

describe("keywordTerms: token counts", () => {
	it("drops a count of thousands that is no known context window", () => {
		assert.deepEqual(terms("used 647k then 350k and 800k of 349k"), ["and", "then", "used"]);
	});

	it("keeps the context windows and model sizes people search for", () => {
		assert.deepEqual(terms("8k 32k 128k 200k 70b 405b"), ["128k", "200k", "32k", "405b", "70b"]);
	});
});

describe("keywordTerms: camelCase identifiers", () => {
	it("splits a camelCase or PascalCase identifier into its words, not one flattened word", () => {
		assert.deepEqual(terms("toOpenAIChatRequest"), ["chat", "open", "request"]);
		assert.deepEqual(terms("TestUnbilledRefusalClosesAtKnownZero"), ["closes", "known", "refusal", "test", "unbilled", "zero"]);
	});

	it("splits an acronym from the word after it, and a trailing acronym from the word before", () => {
		assert.deepEqual(terms("HTTPServer parseURL"), ["http", "parse", "server", "url"]);
		assert.deepEqual(terms("contextKeySwitchKeyID"), ["context", "key", "switch"]);
		assert.equal(keywordTerms("contextKeySwitchKeyID").get("key"), 2);
	});

	it("counts the words of an identifier with the words of the prose around it", () => {
		assert.equal(keywordTerms("the refusal then refusalCharged then Refusal").get("refusal"), 3);
	});

	it("leaves a lowercase word and a capitalised word whole", () => {
		assert.deepEqual(terms("Hello hello HELLO"), ["hello"]);
		assert.equal(keywordTerms("Hello hello HELLO").get("hello"), 3);
	});

	it("splits a camelCase word in any script that has case", () => {
		assert.deepEqual(terms("grandeÉcran"), ["ecran", "grande"]);
	});

	it("keeps a real long word whole", () => {
		assert.deepEqual(terms("internationalization counterrevolutionary"), ["counterrevolutionary", "internationalization"]);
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

	it("drops a single-slash file path whose extension is long", () => {
		assert.deepEqual(terms("open proj/my-rare-thing.properties and conf/site.gitattributes now"), ["and", "now", "open"]);
	});

	it("drops a Windows path with a drive letter, in either case and with accents", () => {
		assert.deepEqual(terms("open C:\\Users\\me\\app\\index.ts now"), ["now", "open"]);
		assert.deepEqual(terms("open d:\\données\\résumé.pdf now"), ["now", "open"]);
	});

	it("drops a UNC path", () => {
		assert.deepEqual(terms("open \\\\fileserver\\share\\report.txt now"), ["now", "open"]);
	});

	it("leaves a lone backslash escape alone, since it is not a path", () => {
		assert.deepEqual(terms("first\\nsecond"), ["first", "nsecond"]);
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
