import type { ModelProvider, ProviderCallRequest, ProviderResponse } from "../../src/bench/provider.js";
import type { VariantContext, VariantResult, VariantRunner } from "../../src/bench/variant-runner.js";
import type { ValeChecker, ValeSummary } from "../../src/bench/vale.js";

/** A deterministic variant runner: `v0-copy` returns the text as it is; every other variant makes one writer call. */
export const copyAndCallRunner: VariantRunner = {
	async run(ctx: VariantContext): Promise<VariantResult> {
		if (ctx.variant.name === "v0-copy") return { rewrite: ctx.text, rewrites: [ctx.text], trace: null };
		const r = await ctx.callModel({
			modelId: ctx.variant.writerModel ?? "writer-cheap",
			system: ctx.variant.systemPrompt,
			staticInstructions: ctx.variant.staticInstructions,
			text: ctx.text,
			draw: 0,
		});
		return { rewrite: r.text, rewrites: [r.text], trace: null };
	},
};

/** A Vale stand-in: a text with the word `very` fails, any other text passes. */
export const fakeVale: ValeChecker = {
	async check(text: string): Promise<ValeSummary> {
		const bad = /\bvery\b/.test(text);
		return { passed: !bad, errors: 0, warnings: bad ? 1 : 0, suggestions: 0, totalAlerts: bad ? 1 : 0, byRule: bad ? { "ai-tells.FillerIntensifier": 1 } : {} };
	},
};

/** A deterministic offline provider: writers drop `very `, the judge picks the shorter text, the rubric judge passes. */
export class OfflineProvider implements ModelProvider {
	readonly name = "offline";
	calls = 0;
	async complete(req: ProviderCallRequest): Promise<ProviderResponse> {
		this.calls++;
		const requestBody = JSON.stringify({ model: req.settings.model, max_tokens: req.settings.maxTokens, system: req.system, user: req.user });
		let text: string;
		let usage: Record<string, unknown>;
		if (req.settings.model.startsWith("judge-") || req.settings.model.startsWith("pref-")) {
			const m = /Version A:\n\n([\s\S]*?)\n\n-----\n\nVersion B:\n\n([\s\S]*)$/.exec(req.user);
			const a = m?.[1] ?? "";
			const b = m?.[2] ?? "";
			text = req.settings.model.startsWith("pref-")
				? JSON.stringify({ items: { facts: { verdict: "pass", evidence: "checked" }, degree: { verdict: "pass", evidence: "kept" }, reasons: { verdict: "pass", evidence: "kept" }, preamble: { verdict: "pass", evidence: "none" }, formatting: { verdict: "na", evidence: "none" }, order: { verdict: "pass", evidence: "kept" }, paragraphs: { verdict: "pass", evidence: "kept" } } })
				: JSON.stringify({ better: b.length <= a.length ? "B" : "A", reason: "shorter" });
			usage = { prompt_tokens: 400, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 300 } };
		} else {
			const marker = "-----\n\n";
			const at = req.user.lastIndexOf(marker);
			text = (at >= 0 ? req.user.slice(at + marker.length) : req.user).replace(/\bvery\b */g, "");
			usage = { prompt_tokens: 500, completion_tokens: 30, prompt_tokens_details: { cached_tokens: 350 }, cost: 0.0005 };
		}
		return { status: text.trim() ? "ok" : "empty", httpStatus: 200, error: null, finishReason: "stop", text, rawBody: JSON.stringify({ text, usage }), requestBody, usage };
	}
	extractText(rawBody: string): string {
		return (JSON.parse(rawBody) as { text: string }).text;
	}
}
