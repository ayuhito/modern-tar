import { cpus } from "node:os";

export const getConcurrency = (value?: number): number => {
	if (value === undefined || value === 0) return cpus().length || 8;
	if (value === Infinity || (Number.isInteger(value) && value > 0))
		return value;
	throw new TypeError("Concurrency must be a positive integer or Infinity.");
};

/** Limit concurrent filesystem operations in submission order. */
export const createOperationQueue = (concurrency: number) => {
	const ready = Promise.resolve();
	const waiting: Array<() => void> = [];
	let active = 0;
	let idle: Promise<void> | undefined;
	let resolveIdle: (() => void) | undefined;

	const release = () => {
		// Hand the slot directly to the oldest waiter.
		const next = waiting.shift();
		if (next) return next();

		active--;
		if (active === 0) {
			resolveIdle?.();
			resolveIdle = undefined;
			idle = undefined;
		}
	};

	return {
		add<T>(op: () => Promise<T>): Promise<T> {
			let slot = ready;
			if (active < concurrency) active++;
			else slot = new Promise<void>((resolve) => waiting.push(resolve));

			// Defer even immediately available operations and forward sync throws.
			const result = slot.then(op);
			result.then(release, release);
			return result;
		},

		onIdle(): Promise<void> {
			if (!active) return ready;
			return (idle ??= new Promise<void>((resolve) => {
				resolveIdle = resolve;
			}));
		},
	};
};
