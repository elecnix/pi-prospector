import { canonicalJson, sha256Hex } from "./hash.js";

/** Separator between the static instructions and the corpus text; the text goes last so the prefix stays cached. */
export const TEXT_SEPARATOR = "\n\n-----\n\n";

export interface RenderedWriterPrompt {
	system: string;
	user: string;
	/** Bytes of the request that stay identical across every text of one variant, model and prompt. */
	staticPrefixBytes: number;
	totalBytes: number;
	renderSha256: string;
}

/** Render one writer request with the system prompt and static instructions first and the text last. */
export function renderWriterPrompt(input: { system: string; staticInstructions: string; text: string }): RenderedWriterPrompt {
	const staticPart = `${input.system}\n\n${input.staticInstructions}${TEXT_SEPARATOR}`;
	const user = `${staticPart}${input.text}`;
	return {
		system: input.system,
		user,
		staticPrefixBytes: Buffer.byteLength(staticPart, "utf8"),
		totalBytes: Buffer.byteLength(input.system, "utf8") + Buffer.byteLength(user, "utf8"),
		renderSha256: sha256Hex(canonicalJson({ system: input.system, user })),
	};
}

/** The judge prompt of the prior study (JS2): fact differences first, then reading ease, then a JSON verdict. */
export const JUDGE_PROMPT_JS2 =
	'You compare two versions of the same text for a busy reader. Which one is called A and which B was decided by a coin, so the order tells you nothing. Work in this order. ' +
	"1. Facts. List each fact, number, name or limit that one version states and the other lacks or states differently. A difference of wording or layout that leaves the fact intact is not a lost fact. Check each candidate against the other version before you list it. " +
	"2. Reading. Say which version gives the main point sooner, in which the reasoning is easier to follow, and in which a detail is easier to find later. " +
	'3. Verdict. A version that lost or changed a fact loses. Otherwise the version that reads better wins. When the two are nearly equal, choose the one with the clearer layout and shorter sentences. Reply with one JSON object and nothing else: {"only_in_A": [...], "only_in_B": [...], "main_point": "A" or "B" or "same", "reasoning": "A" or "B" or "same", "finding": "A" or "B" or "same", "reason": one sentence, "better": "A" or "B"}.';

export function renderJudgeUser(a: string, b: string): string {
	return `Version A:\n\n${a}\n\n-----\n\nVersion B:\n\n${b}`;
}

function extractJsonObject(reply: string): unknown {
	const fenced = reply.replace(/```(?:json)?\s*([\s\S]*?)```/i, "$1");
	const start = fenced.indexOf("{");
	const end = fenced.lastIndexOf("}");
	if (start < 0 || end <= start) return null;
	try {
		return JSON.parse(fenced.slice(start, end + 1));
	} catch {
		return null;
	}
}

export function parseJudgeVerdict(reply: string): "A" | "B" | null {
	const obj = extractJsonObject(reply);
	if (!obj || typeof obj !== "object") return null;
	const better = (obj as Record<string, unknown>)["better"];
	return better === "A" || better === "B" ? better : null;
}

/** Map the judge's pick to a side, given the order: 0 puts the original in A, 1 puts the rewrite in A. */
export function winnerFromVerdict(better: "A" | "B" | null, ord: 0 | 1): "original" | "rewrite" | null {
	if (better === null) return null;
	const pickedRewrite = ord === 0 ? better === "B" : better === "A";
	return pickedRewrite ? "rewrite" : "original";
}

export function pairId(input: { originalSha: string; rewriteSha: string; judgePromptSha: string; panelVersion: string }): string {
	return sha256Hex(canonicalJson(input));
}

/**
 * The deterministic first presentation order for one judge, pair and reading.
 * The matrix calls it once per judge and pair at reading 0, then judges the
 * same pair in the opposite order `1 - order`, so both orders always come up.
 */
export function orderForVote(seed: string, pair: string, judge: string, reading: number): 0 | 1 {
	const digest = sha256Hex(canonicalJson({ seed, pair, judge, reading }));
	return parseInt(digest.slice(0, 2), 16) % 2 === 0 ? 0 : 1;
}

export const PREFERENCE_ITEMS = [
	{ id: "facts", hard: true, description: "keeps every fact, number, name and limit of the original" },
	{ id: "degree", hard: false, description: "keeps the degree and doubt of every claim, such as may, often, most or very" },
	{ id: "reasons", hard: false, description: "keeps every reason and condition the original gives" },
	{ id: "preamble", hard: false, description: "adds no preamble, heading or bold that the original lacks" },
	{ id: "formatting", hard: false, description: "keeps code spans, links and formatting of the original" },
	{ id: "order", hard: false, description: "keeps the order of ideas of the original" },
	{ id: "paragraphs", hard: false, description: "merges no paragraph of the original into another" },
] as const;

export const PREFERENCE_PROMPT =
	`You compare a rewrite with the original text for a busy reader. For each item below, answer "pass", "fail" or "na" and give one sentence of evidence. ` +
	`Reply with one JSON object and nothing else: {"items": {"<id>": {"verdict": "pass"|"fail"|"na", "evidence": "..."}}}. ` +
	`Items: ${PREFERENCE_ITEMS.map((i) => `"${i.id}" means the rewrite ${i.description}`).join("; ")}.`;

export function renderPreferenceUser(original: string, rewrite: string): string {
	return `Original:\n\n${original}\n\n-----\n\nRewrite:\n\n${rewrite}`;
}

export interface PreferenceItemResult {
	verdict: "pass" | "fail" | "na";
	evidence: string;
}

export interface PreferenceResult {
	items: Record<string, PreferenceItemResult>;
	hardFail: boolean;
	softScore: number;
	pass: boolean;
}

/** Score a preference reply. A missing or unreadable reply fails the hard item, so nothing passes unseen. */
export function parsePreferenceReply(reply: string): PreferenceResult {
	const obj = extractJsonObject(reply);
	const rawItems = obj && typeof obj === "object" ? ((obj as Record<string, unknown>)["items"] as Record<string, unknown> | undefined) : undefined;
	const items: Record<string, PreferenceItemResult> = {};
	if (rawItems && typeof rawItems === "object") {
		for (const item of PREFERENCE_ITEMS) {
			const raw = rawItems[item.id];
			if (raw && typeof raw === "object") {
				const verdict = (raw as Record<string, unknown>)["verdict"];
				const evidence = (raw as Record<string, unknown>)["evidence"];
				if (verdict === "pass" || verdict === "fail" || verdict === "na") items[item.id] = { verdict, evidence: typeof evidence === "string" ? evidence : "" };
			}
		}
	}
	const facts = items["facts"];
	const hardFail = facts?.verdict !== "pass";
	const soft = PREFERENCE_ITEMS.filter((i) => !i.hard);
	const scored = soft.filter((i) => items[i.id] && items[i.id]!.verdict !== "na");
	const softScore = scored.length === 0 ? 0 : scored.filter((i) => items[i.id]!.verdict === "pass").length / scored.length;
	return { items, hardFail, softScore, pass: !hardFail };
}
