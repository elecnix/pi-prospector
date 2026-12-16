import type { VariantRunner } from "./variant-runner.js";
import type { ValeChecker } from "./vale.js";
import type { ModelRef } from "./store.js";
import type { VariantSpec } from "./variant-runner.js";

/** Everything a matrix run needs to know besides its variant list and providers. */
export interface MatrixSettings {
	runId: string;
	label: string;
	sampleId: string;
	seed: string;
	corpusPath: string;
	variants: VariantSpec[];
	models: ModelRef[];
	panel: Array<{ name: string; modelId: string }>;
	preferenceJudge: { modelId: string };
	panelVersion: string;
	minVotes?: number;
	bootstrap?: number;
	perHalf?: number;
	benchCommit: string;
}

/** The two seams a run takes: the Vale checker and the variant runner. */
export interface BenchmarkDeps {
	vale: ValeChecker;
	runner: VariantRunner;
}
