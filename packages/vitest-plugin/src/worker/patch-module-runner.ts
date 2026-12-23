export interface RunnerModuleNode {
	evaluated?: boolean;
	promise?: unknown;
}

export interface PatchableModuleRunner {
	transport?: {
		invoke?: (...args: unknown[]) => unknown;
	};
	cachedModule?: (...args: unknown[]) => unknown;
	cachedRequest?: (...args: unknown[]) => unknown;
}

export type RunInRunner = <R>(callback: () => R | Promise<R>) => Promise<R>;

/**
 * Route Vite `ModuleRunner`'s shared module-loading promises through the Runner
 * Durable Object's I/O context so aborting a user Durable Object mid-import
 * (`ctx.abort()`, `reset()`, `abortAllDurableObjects()`) cannot strand the
 * shared promise and hang later imports of that module.
 *
 * - `transport.invoke`: direct RPC transport calls into the host pool.
 * - `cachedModule`: shares one pending `getModuleInformation` promise per URL
 *   (and lazily creates `builtinsPromise`).
 * - `cachedRequest`: shares one pending `mod.promise` until `mod.evaluated && mod.promise`.
 *   Already-evaluated modules with a settled promise perform no I/O and bypass `runInRunner`.
 *
 * See https://github.com/cloudflare/workers-sdk/issues/16785
 */
export function patchModuleRunnerIOContext(
	runner: PatchableModuleRunner,
	runInRunner: RunInRunner
): { hasTransportInvoke: boolean } {
	let hasTransportInvoke = false;

	if (runner.transport?.invoke) {
		hasTransportInvoke = true;
		const originalInvoke = runner.transport.invoke.bind(runner.transport);
		runner.transport.invoke = (...args: unknown[]) => {
			return runInRunner(() => originalInvoke(...args));
		};
	}

	if (runner.cachedModule) {
		const originalCachedModule = runner.cachedModule.bind(runner);
		runner.cachedModule = (...args: unknown[]) => {
			return runInRunner(() => originalCachedModule(...args));
		};
	}

	if (runner.cachedRequest) {
		const originalCachedRequest = runner.cachedRequest.bind(runner);
		runner.cachedRequest = (...args: unknown[]) => {
			const mod = args[1] as RunnerModuleNode | undefined;
			if (mod?.evaluated && mod.promise) {
				return originalCachedRequest(...args);
			}
			return runInRunner(() => originalCachedRequest(...args));
		};
	}

	return { hasTransportInvoke };
}
