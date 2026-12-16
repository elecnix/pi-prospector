import type { ValeChecker } from "./vale.js";
import type { ModelSettings } from "./types.js";

export interface ExternCall {
	extern: string;
	arg: unknown;
}

/** One extern call per line, in the form the variant runner's host protocol gives. */
export function encodeExternCall(call: ExternCall): string {
	return JSON.stringify({ extern: call.extern, arg: call.arg }) + "\n";
}

/** Parse one `{"result": …}` line from the host process. */
export function parseExternResult(line: string): unknown {
	let parsed: unknown;
	try {
		parsed = JSON.parse(line);
	} catch {
		throw new Error(`variant host: unreadable result line: ${line.slice(0, 120)}`);
	}
	if (!parsed || typeof parsed !== "object" || !("result" in parsed)) throw new Error(`variant host: result line has no result field: ${line.slice(0, 120)}`);
	return (parsed as { result: unknown }).result;
}

export interface RunnerRunConfig {
	bin: string;
	/** The flag the variant tool uses to bind a live extern process; configurable because its name may change. */
	bindFlag: string;
	/** Command and arguments of the host process that answers the extern calls. */
	hostCommand: string[];
	moduleOp: string;
	argPath: string;
	files: string[];
}

export function buildRunnerArgs(cfg: RunnerRunConfig): string[] {
	return ["run", cfg.bindFlag, cfg.hostCommand.join(" "), cfg.moduleOp, cfg.argPath, ...cfg.files];
}

export interface VariantCallRequest {
	/** The bench model id to call. */
	modelId: string;
	/** System prompt of the variant. */
	system: string;
	/** Static instructions placed before the text; the bench renders and hashes the request. */
	staticInstructions: string;
	/** The full user-side text that follows the static prefix. */
	text: string;
	draw: number;
}
export interface VariantCallResult {
	text: string;
	status: "ok" | "empty" | "error";
	error: string | null;
}
export interface VariantSpec {
	name: string;
	axes: Record<string, string>;
	/** Path to the variant program that runs the variant. */
	file: string;
	writerModel: string | null;
	systemPrompt: string;
	staticInstructions: string;
	draws: number;
	/** Free-form variant parameters the variant program reads. */
	params: Record<string, unknown>;
}
export interface VariantContext {
	variant: VariantSpec;
	text: string;
	textSha256: string;
	callModel(req: VariantCallRequest): Promise<VariantCallResult>;
	checkVale(text: string): Promise<import("./vale.js").ValeSummary>;
}
export interface VariantResult {
	rewrite: string;
	rewrites: string[];
	trace: unknown;
}
export interface VariantRunner {
	run(ctx: VariantContext): Promise<VariantResult>;
}

export { type ValeChecker };
