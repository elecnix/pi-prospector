/**
 * The terms of a text, for a session's keywords.
 *
 * A pure function over a string: no database, no model, no clock. The index of
 * terms (`session_terms`, see `src/db/keyword-queries.ts`) stores what this
 * returns, so the rules here are the structural noise filter only: a token that
 * can never be a keyword (a number, a hash, a path) is dropped before it is
 * stored, because there are as many of them as there are messages. A stopword
 * is not structural: the stop lists change with the language of the corpus, so
 * they apply when the keywords are ranked (`score.ts`) and a change to them
 * needs no rebuild of the index.
 *
 * `KEYWORD_RULES_VERSION` names these rules. The index is rebuilt when it moves.
 */

/** Moves whenever a rule below changes what a text yields. The migration rebuilds the term index on a move. */
export const KEYWORD_RULES_VERSION = 3;

/** A token shorter than this is not a keyword. */
export const MIN_TERM_LENGTH = 3;
/** A token longer than this is a blob (base64, a minified line), not a word. */
export const MAX_TERM_LENGTH = 40;

const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

const PATH_CHARS = "[\\p{L}\\p{N}\\p{M}_.@%+~-]";
/**
 * Every form a path or a link takes in prose: a URL with a scheme; a path of two
 * segments or more, absolute (`/a/b`), relative (`./a/b`, `../a/b`, `a/b/c`) or
 * from home (`~/a/b`); a single-slash path that names a file (`src/schema.ts`); and a
 * Windows path, with a drive letter (`C:\Users\me`) or as a UNC share (`\\host\share`).
 * A bare backslash path without either is not matched, because it cannot be told from
 * an escape sequence (`first\nsecond`).
 * A single slash without a file extension (`and/or`, `/prospect-sync`) is two
 * words or a command, not a path, and stays. Segments are letters and digits of
 * any script, and the text is folded first, so an accent never ends a path early
 * and leaves its tail behind as a term.
 */
const PATH = new RegExp(
	[
		"\\b[a-z][a-z0-9+.-]*:\\/\\/\\S+",
		`(?:${PATH_CHARS}*\\/){2,}${PATH_CHARS}*`,
		"\\b[a-z]:\\\\\\S*",
		`\\\\\\\\${PATH_CHARS}+\\\\\\S*`,
		`${PATH_CHARS}*\\/[\\p{L}\\p{N}\\p{M}_@%+~-]+\\.[\\p{L}][\\p{L}\\p{N}\\p{M}]{0,15}(?![\\p{L}\\p{N}\\p{M}])`,
	].join("|"),
	"giu",
);

/** A git hash or hex digest: seven or more hex digits, at least one of them a digit, so `defaced` stays a word. */
const HASH = /^(?=.*\d)[0-9a-f]{7,}$/;
const NUMBER = /^\p{N}+$/u;

/** Eight characters is where a mixed letters-and-digits token stops being an identifier like `sha256` and starts being a random id. */
const OPAQUE_ID_LENGTH = 8;
const HAS_LETTER = /\p{L}/u;
const HAS_DIGIT = /\p{N}/u;
/** A word followed by a few digits: `python312`, `typescript5`. A real identifier, however long. */
const WORD_AND_VERSION = /^\p{L}{3,}\p{N}{1,4}$/u;

/**
 * The units a duration, a size or a length is written in: `8m05s`, `939ms`,
 * `2mb`, `16px`, `1000x`. A number then a unit, once or in a run. A bare `70b` or `128k`
 * is not here: a model size and a context size are things people search for.
 */
const MEASURE = /^(?:\d+(?:ns|us|ms|s|m|h|d|w|y|kib|mib|gib|tib|kb|mb|gb|tb|px|pt|rem|em|vh|vw|khz|mhz|ghz|hz|vcpus?|x))+$/;

/**
 * An ISO 8601 date and time, however it is written: `2026-12-12T05:09:49Z`,
 * `2026-07-07 22:29:52.155+02:00`, `2026-12-12T05:09`. Without this rule a split on
 * the hyphens and colons leaves `12t05` behind. A bare date goes with it: its parts
 * are numbers, so it never yielded a term, and one rule is simpler than two.
 */
const ISO_DATETIME = /\b\d{4}-\d{2}-\d{2}(?:[t ]\d{2}:\d{2}(?::\d{2}(?:[.,]\d+)?)?(?:z|[+-]\d{2}(?::?\d{2})?)?)?(?![\p{L}\p{N}])/giu;

/**
 * What a timestamp leaves once its separators are gone: a compact stamp
 * (`20261212t050949z`), the day-and-hour of a stamp already split (`15t03`), or the
 * hour and minute after a `t` (`t0709`). A letter `t` between digits, or in front of
 * two to six of them, is a time of day and no subject.
 */
const TIMESTAMP_FRAGMENT = /^(?:\d{1,8}t\d{2,6}z?|t\d{2,6})$/;

/** A clock time (`10am`) and an ordinal (`1st`, `22nd`): a number, written the way a person says it. */
const CLOCK_OR_ORDINAL = /^\d{1,2}(?:am|pm)$|^\d+(?:st|nd|rd|th)$/;

/**
 * A count of thousands (`647k`, `350k`): tokens used, rows read, lines changed. The
 * sizes people look for stay, being a short list that models and context windows
 * really come in (`32k`, `128k`, `200k`); the rest of the counts are one session's.
 */
const THOUSANDS = /^(\d+)k$/;
const CONTEXT_WINDOWS_K = new Set([4, 8, 16, 32, 64, 100, 128, 200, 256, 400, 512, 1000, 2000]);
function isCount(word: string): boolean {
	const m = THOUSANDS.exec(word);
	return m !== null && !CONTEXT_WINDOWS_K.has(Number(m[1]));
}

/**
 * The boundary inside a camelCase or PascalCase identifier: a lowercase letter
 * then an uppercase one (`toOpen`), or the last capital of an acronym before a
 * capitalised word (`HTTPServer`: `HTTP`, `Server`). Lowercasing first would
 * flatten `toOpenAIChatRequest` into one long word that no other text uses.
 */
const CASE_BOUNDARY = /(?<=\p{Ll})(?=\p{Lu})|(?<=\p{Lu})(?=\p{Lu}\p{Ll})/gu;
const WORD_RUN = /[\p{L}\p{M}\p{N}]+/gu;
const HAS_ANY_DIGIT = /\p{N}/u;

/**
 * A run with a digit in it is left whole: `Ab3Xy9Qz1LmN` is a random id and not
 * three words, and `isOpaqueId` decides what to do with it.
 */
function splitCase(run: string): string {
	return HAS_ANY_DIGIT.test(run) ? run : run.replace(CASE_BOUNDARY, " ");
}

/**
 * A token that mixes letters and digits, is eight characters or longer, and is not
 * a word with a short version suffix: a base36, base62, cuid or nanoid. `sha256`,
 * `es2022`, `k8s` and `gpt4` stay, being short, and so do `python312` and
 * `typescript5`, being a word and a suffix.
 */
function isOpaqueId(word: string): boolean {
	return word.length >= OPAQUE_ID_LENGTH && HAS_LETTER.test(word) && HAS_DIGIT.test(word) && !WORD_AND_VERSION.test(word);
}
const COMBINING_MARKS = /[̀-ͯ]+/g;
/** A word is letters, digits and the combining marks that belong to them (Devanagari matras, Arabic harakat, Hebrew points). The Latin accents were folded away already. */
const NOT_WORD = /[^\p{L}\p{N}\p{M}]+/u;

/** Lowercase and remove the Latin combining marks, so `Résumé` and `resume` are one term. */
export function foldTerm(text: string): string {
	return text.toLowerCase().normalize("NFD").replace(COMBINING_MARKS, "");
}

/** The terms of `text` with how many times each occurs. */
export function keywordTerms(text: string): Map<string, number> {
	const counts = new Map<string, number>();
	// Ids, paths and links go first, on the text as written, and timestamps after them: a
	// link or a path that holds a date is dropped whole, and a case boundary inside a path
	// would break it in two. A split inside a timestamp leaves fragments, so it goes next.
	const plain = text.replace(UUID, " ").normalize("NFC").replace(PATH, " ").replace(ISO_DATETIME, " ");
	const words = foldTerm(plain.replace(WORD_RUN, splitCase)).split(NOT_WORD);
	for (const word of words) {
		if (word.length < MIN_TERM_LENGTH || word.length > MAX_TERM_LENGTH) continue;
		if (NUMBER.test(word) || HASH.test(word) || MEASURE.test(word) || isOpaqueId(word)) continue;
		if (TIMESTAMP_FRAGMENT.test(word) || CLOCK_OR_ORDINAL.test(word) || isCount(word)) continue;
		counts.set(word, (counts.get(word) ?? 0) + 1);
	}
	return counts;
}
