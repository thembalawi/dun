import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { FingerprintInputs } from "~/core/cache";
import { checkCache, diagnoseCache, writeCache } from "~/core/cache";
import type { Task } from "~/core/model";

import { initGit } from "../helpers";
import { TASK_EXTRAS } from "./task-extras";

let dir: string;

/** Remove the stored-outputs copies (keep the manifests). */
function dropStore(root: string): void {
	const cache = join(root, ".dun", "cache");
	for (const entry of readdirSync(cache)) {
		if (!entry.endsWith(".json")) {
			rmSync(join(cache, entry), { recursive: true, force: true });
		}
	}
}

function makeTask(overrides: Partial<Task> = {}): Task {
	return {
		name: "build",
		desc: undefined,
		group: undefined,
		...TASK_EXTRAS,
		deps: [],
		depEdges: [],
		env: undefined,
		args: {},
		inputs: ["src/**/*.txt"],
		outputs: [],
		watch: [],
		persistent: false,
		ready: undefined,
		retry: undefined,
		timeoutMs: undefined,
		cwd: dir,
		run: () => {},
		sourceConfig: join(dir, "do.ts"),
		localName: "build",
		...overrides,
	};
}

const baseInputs = (): FingerprintInputs => ({
	envOutput: null,
	mode: "",
	args: {},
	rest: [],
	depFingerprints: [],
	depOutputs: [],
});

/** Stands in for a Standard Schema: the cache only asks whether `env` is one. */
const SCHEMA = {
	"~standard": { version: 1, vendor: "test", validate: (value: unknown) => ({ value }) },
} as unknown as Task["env"];

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "dun-cache-unit-"));
	mkdirSync(join(dir, "src"), { recursive: true });
	writeFileSync(join(dir, "src", "a.txt"), "alpha");
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

/** Run `body` with process env keys set (undefined deletes), restoring them afterwards. */
async function withEnv(
	values: Record<string, string | undefined>,
	body: () => Promise<void>,
): Promise<void> {
	const saved = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
	const apply = (next: Record<string, string | undefined>): void => {
		for (const [key, value] of Object.entries(next)) {
			if (value === undefined) {
				delete process.env[key];
			} else {
				process.env[key] = value;
			}
		}
	};
	apply(values);
	try {
		await body();
	} finally {
		apply(saved);
	}
}

/** Write the manifest for the current state, then report whether the next check hits. */
async function primed(task: Task, inputs: FingerprintInputs = baseInputs()): Promise<void> {
	await writeCache(dir, task, await checkCache(dir, task, inputs, false));
	expect((await checkCache(dir, task, inputs, false)).hit).toBe(true);
}

describe("checkCache", () => {
	test("missing outputs with no stored copy turn a fingerprint match into a miss", async () => {
		const task = makeTask({ outputs: ["out/**"] });
		mkdirSync(join(dir, "out"));
		writeFileSync(join(dir, "out", "bundle.js"), "x");
		const cold = await checkCache(dir, task, baseInputs(), false);
		await writeCache(dir, task, cold);
		dropStore(dir);
		rmSync(join(dir, "out"), { recursive: true });
		expect((await checkCache(dir, task, baseInputs(), false)).hit).toBe(false);
	});

	test("every fingerprint input component invalidates independently", async () => {
		const task = makeTask({ env: SCHEMA });
		const base = await checkCache(dir, task, baseInputs(), false);
		const variants: FingerprintInputs[] = [
			{ ...baseInputs(), envOutput: { KEY: "v" } },
			{ ...baseInputs(), mode: "prod" },
			{ ...baseInputs(), args: { mode: "prod" } },
			{ ...baseInputs(), rest: ["--bail"] },
			{ ...baseInputs(), depFingerprints: ["abc"] },
			{ ...baseInputs(), depOutputs: ['{"v":1}'] },
		];
		for (const inputs of variants) {
			expect((await checkCache(dir, task, inputs, false)).fingerprint).not.toBe(base.fingerprint);
		}
	});
});

describe("the env in the key", () => {
	const A = "DUN_CACHE_UNIT_A";
	const B = "DUN_CACHE_UNIT_B";
	const OTHER = "DUN_CACHE_UNIT_OTHER";
	const clean = { [A]: undefined, [B]: undefined, [OTHER]: undefined };

	test("a task's own env files count", async () => {
		await withEnv(clean, async () => {
			const task = makeTask({ envFiles: [join(dir, ".env.platform")] });
			writeFileSync(join(dir, ".env.platform"), `${A}=one\n`);
			await primed(task);
			writeFileSync(join(dir, ".env.platform"), `${A}=two\n`);
			expect((await checkCache(dir, task, baseInputs(), false)).hit).toBe(false);
		});
	});
});

describe("script tasks", () => {
	test("the command text (and its pre/post scripts) is in the key", async () => {
		const scripts = (build: string, prebuild?: string): void => {
			writeFileSync(
				join(dir, "package.json"),
				JSON.stringify({ scripts: { build, ...(prebuild === undefined ? {} : { prebuild }) } }),
			);
		};
		scripts("tsc -p .");
		const task = makeTask({
			kind: "script",
			run: undefined,
			script: "build",
			sourceConfig: join(dir, "package.json"),
		});
		await primed(task);
		scripts("tsc -p tsconfig.build.json");
		const diagnosis = await diagnoseCache(dir, task, baseInputs(), false);
		expect(diagnosis.reasons.map((r) => r.kind)).toEqual(["def-changed"]);
		await primed(task);
		scripts("tsc -p tsconfig.build.json", "rm -rf dist");
		expect((await checkCache(dir, task, baseInputs(), false)).hit).toBe(false);
	});
});

describe("the input file set", () => {
	const broad = () => makeTask({ inputs: ["**/*.txt"] });

	test("outside git: node_modules and the state dir are never hashed unless named", async () => {
		mkdirSync(join(dir, "node_modules", "pkg"), { recursive: true });
		writeFileSync(join(dir, "node_modules", "pkg", "x.txt"), "dep");
		mkdirSync(join(dir, ".dun"), { recursive: true });
		writeFileSync(join(dir, ".dun", "state.txt"), "state");
		const decision = await checkCache(dir, broad(), baseInputs(), false);
		expect(Object.keys(decision.files)).toEqual(["src/a.txt"]);

		const named = makeTask({ inputs: ["node_modules/pkg/**"] });
		expect(Object.keys((await checkCache(dir, named, baseInputs(), false)).files)).toEqual([
			"node_modules/pkg/x.txt",
		]);
	});

	test("inside git: node_modules is never hashed, even committed and not ignored", async () => {
		mkdirSync(join(dir, "node_modules", "pkg"), { recursive: true });
		writeFileSync(join(dir, "node_modules", "pkg", "x.txt"), "dep");
		expect(await initGit(dir)).toBe(true);
		const decision = await checkCache(dir, broad(), baseInputs(), false);
		expect(Object.keys(decision.files)).toEqual(["src/a.txt"]);
	});

	test("inside git: a new untracked input file is seen and misses; an ignored one is not", async () => {
		expect(await initGit(dir)).toBe(true);
		writeFileSync(join(dir, ".gitignore"), ".dun/\nout/\n*.log.txt\n");
		const task = broad();
		await primed(task);

		writeFileSync(join(dir, "src", "debug.log.txt"), "ignored");
		// A task with no predecessors reuses the run's file list; a new run (or watch) reads it again.
		const { invalidateFileLists } = await import("~/core/globs");
		invalidateFileLists();
		expect((await checkCache(dir, task, baseInputs(), false)).hit).toBe(true);

		writeFileSync(join(dir, "src", "new.txt"), "untracked");
		invalidateFileLists();
		const diagnosis = await diagnoseCache(dir, task, baseInputs(), false);
		expect(diagnosis.hit).toBe(false);
		expect(diagnosis.reasons).toEqual([
			{ kind: "inputs-changed", added: ["src/new.txt"], removed: [], modified: [] },
		]);
	});

	test("inside git: a pattern into an ignored directory is read from disk", async () => {
		expect(await initGit(dir)).toBe(true);
		mkdirSync(join(dir, "out"), { recursive: true });
		writeFileSync(join(dir, "out", "bundle.txt"), "built");
		const task = makeTask({ inputs: ["out/**"] });
		expect(Object.keys((await checkCache(dir, task, baseInputs(), false)).files)).toEqual([
			"out/bundle.txt",
		]);
		// The broad pattern does not reach into the ignored directory.
		expect(Object.keys((await checkCache(dir, broad(), baseInputs(), false)).files)).toEqual([
			"src/a.txt",
		]);
	});
});
