import { spawn } from "node:child_process";

export interface ValeSummary {
	passed: boolean;
	errors: number;
	warnings: number;
	suggestions: number;
	totalAlerts: number;
	byRule: Record<string, number>;
}

interface Alert {
	Check?: unknown;
	Severity?: unknown;
}

/** Summarize Vale's JSON output. A rewrite passes with zero error and zero warning alerts. */
export function summarizeVale(parsed: unknown): ValeSummary {
	const byRule: Record<string, number> = {};
	let errors = 0;
	let warnings = 0;
	let suggestions = 0;
	let totalAlerts = 0;
	const files = parsed && typeof parsed === "object" ? Object.values(parsed as Record<string, unknown>) : [];
	for (const alerts of files) {
		if (!Array.isArray(alerts)) continue;
		for (const raw of alerts as Alert[]) {
			const sev = raw.Severity;
			const check = typeof raw.Check === "string" ? raw.Check : "unknown";
			totalAlerts++;
			byRule[check] = (byRule[check] ?? 0) + 1;
			if (sev === "error") errors++;
			else if (sev === "warning") warnings++;
			else suggestions++;
		}
	}
	return { passed: errors === 0 && warnings === 0, errors, warnings, suggestions, totalAlerts, byRule };
}

export interface ValeChecker {
	check(text: string): Promise<ValeSummary>;
}

export interface ValeCliOptions {
	/** Path to the `.vale.ini` of the checkout that owns the rules. Read by path; nothing is copied. */
	configPath: string;
	/** The vale executable. */
	bin?: string;
	timeoutMs?: number;
}

/** Run Vale on one text through a pipe, with no temporary file. */
export class ValeCli implements ValeChecker {
	private readonly bin: string;
	private readonly timeoutMs: number;
	constructor(private readonly options: ValeCliOptions) {
		this.bin = options.bin ?? "vale";
		this.timeoutMs = options.timeoutMs ?? 30_000;
	}

	check(text: string): Promise<ValeSummary> {
		const args = ["--config", this.options.configPath, "--no-global", "--no-exit", "--no-color", "--no-wrap", "--output=JSON", "--ext=.md"];
		return new Promise((resolve, reject) => {
			const child = spawn(this.bin, args, { stdio: ["pipe", "pipe", "pipe"] });
			// Vale may exit before reading its input; EPIPE on stdin must not become an uncaught error.
			child.stdin.on("error", () => {});
			let stdout = "";
			let stderr = "";
			const timer = setTimeout(() => child.kill("SIGKILL"), this.timeoutMs);
			child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
			child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
			child.on("error", (err) => {
				clearTimeout(timer);
				reject(new Error(`vale could not run: ${err.message}`));
			});
			child.on("close", (code) => {
				clearTimeout(timer);
				if (stdout.trim() === "") {
					reject(new Error(`vale returned no output (exit ${code}): ${stderr.slice(0, 200)}`));
					return;
				}
				// --no-exit keeps a lint alert at exit 0, so any non-zero code means Vale itself failed and its output cannot be trusted.
				if (code !== 0) {
					reject(new Error(`vale failed (exit ${code}): ${stderr.slice(0, 200)}`));
					return;
				}
				let parsed: unknown;
				try {
					parsed = JSON.parse(stdout);
				} catch {
					reject(new Error(`vale returned unreadable output (exit ${code}): ${stderr.slice(0, 200)}`));
					return;
				}
				resolve(summarizeVale(parsed));
			});
			child.stdin.end(text, "utf8");
		});
	}
}
