import { describe, it, vi } from "vitest";
import { patchModuleRunnerIOContext } from "../src/worker/patch-module-runner";
import type {
	PatchableModuleRunner,
	RunnerModuleNode,
} from "../src/worker/patch-module-runner";

/**
 * Simulates `runInRunnerObject` isolating shared module promises inside the
 * Runner DO's I/O context so aborting one caller's context cannot strand a
 * shared promise owned by the runner.
 */
function createContextTracker() {
	let activeContext = "caller-a";
	const contexts = {
		cachedModule: [] as string[],
		cachedRequest: [] as string[],
		invoke: [] as string[],
	};
	const runInRunner = async <R>(callback: () => R | Promise<R>): Promise<R> => {
		const prev = activeContext;
		activeContext = "runner-do";
		try {
			return await callback();
		} finally {
			activeContext = prev;
		}
	};
	return {
		setContext(ctx: string) {
			activeContext = ctx;
		},
		getContext() {
			return activeContext;
		},
		contexts,
		runInRunner,
	};
}

describe("patchModuleRunnerIOContext", () => {
	it("runs cachedModule, unevaluated cachedRequest, and transport.invoke in the runner context", async ({
		expect,
	}) => {
		const tracker = createContextTracker();
		const runner: PatchableModuleRunner = {
			transport: {
				invoke: vi.fn((method: unknown, params: unknown) => {
					tracker.contexts.invoke.push(tracker.getContext());
					return { method, params };
				}),
			},
			cachedModule: vi.fn((url: unknown, importer: unknown) => {
				tracker.contexts.cachedModule.push(tracker.getContext());
				return { url, importer, evaluated: false };
			}),
			cachedRequest: vi.fn(
				(
					url: unknown,
					mod: unknown,
					callstack: unknown,
					metadata: unknown
				) => {
					tracker.contexts.cachedRequest.push(tracker.getContext());
					return { url, mod, callstack, metadata };
				}
			),
		};

		const { hasTransportInvoke } = patchModuleRunnerIOContext(
			runner,
			tracker.runInRunner
		);
		expect(hasTransportInvoke).toBe(true);

		tracker.setContext("do-a");
		await expect(
			runner.transport?.invoke?.("fetchModule", ["/mod.ts"])
		).resolves.toEqual({ method: "fetchModule", params: ["/mod.ts"] });

		const mod = (await runner.cachedModule?.(
			"/mod.ts",
			"/importer.ts"
		)) as RunnerModuleNode & { url: string; importer: string };
		expect(mod).toEqual({
			url: "/mod.ts",
			importer: "/importer.ts",
			evaluated: false,
		});

		const reqResult = await runner.cachedRequest?.(
			"/mod.ts",
			mod,
			["/entry.ts"],
			{ source: "test" }
		);
		expect(reqResult).toEqual({
			url: "/mod.ts",
			mod,
			callstack: ["/entry.ts"],
			metadata: { source: "test" },
		});

		expect(tracker.contexts.invoke).toEqual(["runner-do"]);
		expect(tracker.contexts.cachedModule).toEqual(["runner-do"]);
		expect(tracker.contexts.cachedRequest).toEqual(["runner-do"]);
	});

	it("does not bounce through runInRunner once a module is already evaluated with a promise", async ({
		expect,
	}) => {
		const tracker = createContextTracker();
		let runInRunnerCalls = 0;
		const runInRunner = <R>(cb: () => R | Promise<R>): Promise<R> => {
			runInRunnerCalls += 1;
			return tracker.runInRunner(cb);
		};
		const runner: PatchableModuleRunner = {
			cachedRequest: vi.fn((_url: unknown, mod: unknown) => ({
				ctx: tracker.getContext(),
				mod,
			})),
		};

		patchModuleRunnerIOContext(runner, runInRunner);
		tracker.setContext("do-b");

		const evaluatedMod: RunnerModuleNode = {
			evaluated: true,
			promise: Promise.resolve({}),
		};
		const result = runner.cachedRequest?.("/already.ts", evaluatedMod, []);
		expect(result).toEqual({ ctx: "do-b", mod: evaluatedMod });
		expect(runInRunnerCalls).toBe(0);

		const evaluatedWithoutPromise: RunnerModuleNode = { evaluated: true };
		const reevalResult = await runner.cachedRequest?.(
			"/reeval.ts",
			evaluatedWithoutPromise,
			[]
		);
		expect(reevalResult).toEqual({
			ctx: "runner-do",
			mod: evaluatedWithoutPromise,
		});
		expect(runInRunnerCalls).toBe(1);

		const pendingMod: RunnerModuleNode = { evaluated: false };
		const pendingResult = await runner.cachedRequest?.(
			"/pending.ts",
			pendingMod,
			[]
		);
		expect(pendingResult).toEqual({ ctx: "runner-do", mod: pendingMod });
		expect(runInRunnerCalls).toBe(2);
	});

	it("prevents an aborted caller during cachedModule or cachedRequest from hanging later imports", async ({
		expect,
	}) => {
		const tracker = createContextTracker();
		const pendingLookups = new Map<string, Promise<{ id: string }>>();
		const pendingEvals = new Map<string, Promise<string>>();

		const runner: PatchableModuleRunner = {
			cachedModule: (url: unknown) => {
				const key = String(url);
				const existing = pendingLookups.get(key);
				if (existing) return existing;
				// If a non-runner DO owns this promise and aborts, it never settles.
				const owner = tracker.getContext();
				const p = new Promise<{ id: string }>((resolve) => {
					if (owner === "runner-do") {
						setTimeout(() => resolve({ id: key }), 5);
					}
				}).finally(() => {
					pendingLookups.delete(key);
				});
				pendingLookups.set(key, p);
				return p;
			},
			cachedRequest: (url: unknown, mod: unknown) => {
				const key = String(url);
				const node = mod as RunnerModuleNode;
				const existing = pendingEvals.get(key);
				if (existing) return existing;
				const owner = tracker.getContext();
				const p = new Promise<string>((resolve) => {
					if (owner === "runner-do") {
						setTimeout(() => resolve(`evaluated:${key}`), 5);
					}
				}).finally(() => {
					node.evaluated = true;
					pendingEvals.delete(key);
				});
				pendingEvals.set(key, p);
				return p;
			},
		};

		patchModuleRunnerIOContext(runner, tracker.runInRunner);

		tracker.setContext("aborted-do");
		const lookupA = runner.cachedModule?.("/slow.ts", "/a.ts");
		tracker.setContext("healthy-do");
		const lookupB = runner.cachedModule?.("/slow.ts", "/b.ts");
		expect(await lookupA).toEqual({ id: "/slow.ts" });
		expect(await lookupB).toEqual({ id: "/slow.ts" });

		const slowMod: RunnerModuleNode = { evaluated: false };
		tracker.setContext("aborted-do");
		const evalA = runner.cachedRequest?.("/slow.ts", slowMod, []);
		tracker.setContext("healthy-do");
		const evalB = runner.cachedRequest?.("/slow.ts", slowMod, []);
		expect(await evalA).toBe("evaluated:/slow.ts");
		expect(await evalB).toBe("evaluated:/slow.ts");
		expect(slowMod.evaluated).toBe(true);
	});

	it("reports missing transport.invoke cleanly without throwing", ({
		expect,
	}) => {
		const tracker = createContextTracker();
		const res = patchModuleRunnerIOContext({}, tracker.runInRunner);
		expect(res.hasTransportInvoke).toBe(false);
	});
});
