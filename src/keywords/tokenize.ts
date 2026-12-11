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
export const KEYWORD_RULES_VERSION = 2;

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
 * `2mb`, `16px`. A number then a unit, once or in a run. A bare `70b` or `128k`
 * is not here: a model size and a context size are things people search for.
 */
const MEASURE = /^(?:\d+(?:ns|us|ms|s|m|h|d|w|y|kib|mib|gib|tib|kb|mb|gb|tb|px|pt|rem|em|vh|vw|khz|mhz|ghz|hz))+$/;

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
	const words = foldTerm(text).replace(UUID, " ").replace(PATH, " ").split(NOT_WORD);
	for (const word of words) {
		if (word.length < MIN_TERM_LENGTH || word.length > MAX_TERM_LENGTH) continue;
		if (NUMBER.test(word) || HASH.test(word) || MEASURE.test(word) || isOpaqueId(word)) continue;
		counts.set(word, (counts.get(word) ?? 0) + 1);
	}
	return counts;
}
