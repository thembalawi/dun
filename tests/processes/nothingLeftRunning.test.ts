import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

import { CLI, cliEnv, runCli, tempProject } from "../helpers";

const IS_WINDOWS = process.platform === "win32";

/**
 * A program that starts a grandchild, records both pids in `pids.json`, and
 * then runs forever. With `stubborn`, both ignore SIGTERM, so only a hard
 * kill of the whole tree stops them.
 */
const TREE_SCRIPT = `
import { writeFileSync } from "node:fs";
const stubborn = process.argv.includes("stubborn");
const keep = stubborn ? 'process.on("SIGTERM", () => {}); ' : "";
if (stubborn) process.on("SIGTERM", () => {});
const child = Bun.spawn([process.execPath, "-e", keep + "setInterval(() => {}, 1000)"], {
	stdin: "ignore",
	stdout: "ignore",
	stderr: "ignore",
});
writeFileSync("pids.json", JSON.stringify({ parent: process.pid, child: child.pid }));
console.log("TREE UP");
setInterval(() => {}, 1000);
`;

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

function treePids(dir: string): number[] {
	const file = join(dir, "pids.json");
	if (!existsSync(file)) {
		throw new Error("the task never wrote pids.json — it did not start before the timeout");
	}
	const pids = JSON.parse(readFileSync(file, "utf8")) as { parent: number; child: number };
	return [pids.parent, pids.child];
}

/** Poll until no pid is alive (true), or give up after `ms` (false). */
async function allGone(pids: readonly number[], ms: number): Promise<boolean> {
	const deadline = Date.now() + ms;
	while (pids.some(alive)) {
		if (Date.now() > deadline) {
			return false;
		}
		await Bun.sleep(50);
	}
	return true;
}

/** Last resort so a failing test never leaves processes behind. */
function reap(pids: readonly number[]): void {
	for (const pid of pids) {
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			// gone
		}
	}
}

function treeProject(body: string): string {
	return tempProject("tree", {
		"tree.ts": TREE_SCRIPT,
		"do.ts": `import { defineTasks } from "{{dun}}";\nexport default defineTasks({\n${body}\n});\n`,
	});
}

describe("a stopped task leaves no process behind", () => {
	test("a timed-out command task: the command and its grandchild are gone", async () => {
		const dir = treeProject(`tree: { timeoutMs: 2000, run: "bun tree.ts" },`);
		let pids: number[] = [];
		try {
			const result = await runCli(dir, ["tree"]);
			expect(result.exitCode).toBe(1);
			expect(result.stderr).toContain("timed out after 2000ms");
			pids = treePids(dir);
			expect(await allGone(pids, 5000)).toBe(true);
		} finally {
			reap(pids);
			rmSync(dir, { recursive: true, force: true });
		}
	}, 30_000);

	test("a timed-out command whose tree ignores SIGTERM is killed after the grace period", async () => {
		const dir = treeProject(`tree: { timeoutMs: 2000, run: "bun tree.ts stubborn" },`);
		let pids: number[] = [];
		try {
			const startedAt = Date.now();
			const result = await runCli(dir, ["tree"]);
			expect(result.exitCode).toBe(1);
			pids = treePids(dir);
			expect(await allGone(pids, 5000)).toBe(true);
			// 2s budget + 5s grace (POSIX) + margin.
			expect(Date.now() - startedAt).toBeLessThan(15_000);
		} finally {
			reap(pids);
			rmSync(dir, { recursive: true, force: true });
		}
	}, 30_000);

	test("a timed-out function task: the shell command it started is gone", async () => {
		const dir = treeProject(
			`tree: { timeoutMs: 2000, run: async ({ $ }) => { await $\`bun tree.ts stubborn\`; } },`,
		);
		let pids: number[] = [];
		try {
			const result = await runCli(dir, ["tree"]);
			expect(result.exitCode).toBe(1);
			expect(result.stderr).toContain("timed out after 2000ms");
			pids = treePids(dir);
			expect(await allGone(pids, 5000)).toBe(true);
		} finally {
			reap(pids);
			rmSync(dir, { recursive: true, force: true });
		}
	}, 30_000);

	// After a cooperative exit the orphan is reached through its process
	// group; Windows has no groups (documented limit).
	test.skipIf(IS_WINDOWS)(
		"a function task that returns on abort: what it left running is swept",
		async () => {
			const dir = treeProject(
				`tree: { timeoutMs: 2000, run: async ({ $, signal }) => { $\`bun tree.ts\`.catch(() => {}); await new Promise((done) => signal.addEventListener("abort", done)); } },`,
			);
			let pids: number[] = [];
			try {
				const result = await runCli(dir, ["tree"]);
				expect(result.exitCode).toBe(1);
				pids = treePids(dir);
				expect(await allGone(pids, 5000)).toBe(true);
			} finally {
				reap(pids);
				rmSync(dir, { recursive: true, force: true });
			}
		},
		30_000,
	);

	// Signals cannot be sent to a console program on Windows.
	test.skipIf(IS_WINDOWS)(
		"Ctrl-C on a piped run stops every task tree",
		async () => {
			const dir = treeProject(`a: "bun tree.ts",\nb: "bun -e \\"setInterval(() => {}, 1000)\\"",`);
			let pids: number[] = [];
			try {
				const proc = Bun.spawn([process.execPath, CLI, "--color=never", "a", "b"], {
					cwd: dir,
					stdout: "pipe",
					stderr: "pipe",
					env: { ...cliEnv(), NO_COLOR: "1" },
				});
				const deadline = Date.now() + 10_000;
				while (!existsSync(join(dir, "pids.json")) && Date.now() < deadline) {
					await Bun.sleep(50);
				}
				pids = treePids(dir);
				proc.kill("SIGINT");
				expect(await proc.exited).toBe(130);
				expect(await allGone(pids, 5000)).toBe(true);
			} finally {
				reap(pids);
				rmSync(dir, { recursive: true, force: true });
			}
		},
		30_000,
	);

	// A terminal sends Ctrl-C to its whole foreground process group.
	test.skipIf(IS_WINDOWS)(
		"Ctrl-C at a terminal reaches a foreground task's tree; the run ends interrupted",
		async () => {
			const dir = treeProject(`tree: "bun tree.ts",`);
			let pids: number[] = [];
			try {
				const proc = Bun.spawn([process.execPath, CLI, "--color=never", "tree"], {
					cwd: dir,
					stdout: "pipe",
					stderr: "pipe",
					detached: true,
					env: { ...cliEnv(), NO_COLOR: "1", DUN_ASSUME_TTY: "1" },
				});
				const deadline = Date.now() + 10_000;
				while (!existsSync(join(dir, "pids.json")) && Date.now() < deadline) {
					await Bun.sleep(50);
				}
				pids = treePids(dir);
				process.kill(-proc.pid, "SIGINT");
				const code = await proc.exited;
				if (code !== 130) {
					console.error(await new Response(proc.stderr as ReadableStream<Uint8Array>).text());
				}
				expect(code).toBe(130);
				expect(await allGone(pids, 5000)).toBe(true);
			} finally {
				reap(pids);
				rmSync(dir, { recursive: true, force: true });
			}
		},
		30_000,
	);
});
