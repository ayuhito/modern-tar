import { EMPTY } from "./constants";

interface ChunkQueue {
	push(chunk: Uint8Array): void;
	available(): number;
	peek(bytes: number): Readonly<Uint8Array> | null;
	discard(bytes: number): void;
	pull(bytes: number): Uint8Array | null;
	pull(bytes: number, callback: (chunk: Uint8Array) => boolean): number;
}

const INITIAL_CAPACITY = 256;

/**
 * Creates a circular buffer for streaming TAR archive parsing.
 *
 * This queue manages pulls and pushes Uint8Array chunks from the unpacker stream with
 * specific sizes in mind (like 512-byte headers and file data). It automatically grows
 * if needed and returns zero copy views if possible.
 */
export const createChunkQueue = (): ChunkQueue => {
	let chunks = new Array<Uint8Array>(INITIAL_CAPACITY);
	let capacityMask = chunks.length - 1;
	let head = 0;
	let tail = 0;
	// Only the head can be partially consumed. Keep the original view until it is exhausted.
	let offset = 0;
	let totalAvailable = 0;

	const consumeFromHead = (count: number): void => {
		offset += count;
		if (offset === chunks[head].length) {
			offset = 0;
			chunks[head] = EMPTY;
			head = (head + 1) & capacityMask;
		}

		totalAvailable -= count;

		// Forcefully resetting lets the GC reclaim memory for large queues.
		if (totalAvailable === 0 && chunks.length > INITIAL_CAPACITY) {
			chunks = new Array<Uint8Array>(INITIAL_CAPACITY);
			capacityMask = INITIAL_CAPACITY - 1;
			head = 0;
			tail = 0;
		}
	};

	/**
	 * Read a specific number of bytes into a readable buffer.
	 *
	 * @returns `null` if not enough data is available.
	 * @returns `Uint8Array` of the requested size otherwise.
	 * @returns Number of bytes fed if a callback is provided.
	 */
	function pull(bytes: number): Uint8Array | null;
	function pull(
		bytes: number,
		callback: (chunk: Uint8Array) => boolean,
	): number;
	function pull(
		bytes: number,
		callback?: (chunk: Uint8Array) => boolean,
	): Uint8Array | number | null {
		if (!callback) {
			const chunk = queue.peek(bytes);
			if (chunk) queue.discard(bytes);
			return chunk;
		}

		const limit = Math.min(bytes, totalAvailable);
		let fed = 0;

		while (fed < limit) {
			const chunk = chunks[head];
			const count = Math.min(limit - fed, chunk.length - offset);
			const segment =
				count === chunk.length ? chunk : chunk.subarray(offset, offset + count);

			consumeFromHead(count);
			fed += count;
			if (!callback(segment)) break;
		}

		return fed;
	}

	const queue: ChunkQueue = {
		/** Adds a new chunk to the end of the queue. */
		push: (chunk: Uint8Array): void => {
			if (chunk.length === 0) return;

			if (((tail + 1) & capacityMask) === head) {
				// One slot stays empty, so a full ring holds exactly capacityMask chunks.
				const grown = new Array<Uint8Array>(chunks.length * 2);
				for (let i = 0; i < capacityMask; i++)
					grown[i] = chunks[(head + i) & capacityMask];

				chunks = grown;
				head = 0;
				tail = capacityMask;
				capacityMask = chunks.length - 1;
			}

			chunks[tail] = chunk;
			tail = (tail + 1) & capacityMask;
			totalAvailable += chunk.length;
		},

		/** Get total bytes available across all chunks */
		available: (): number => totalAvailable,

		/** Looks at the next `bytes` of data without consuming them. */
		peek: (bytes: number): Readonly<Uint8Array> | null => {
			if (totalAvailable < bytes) return null;
			if (bytes === 0) return EMPTY;

			const first = chunks[head];
			if (bytes <= first.length - offset)
				return bytes === first.length
					? first
					: first.subarray(offset, offset + bytes);

			// Only fragmented reads require a copy.
			const result = new Uint8Array(bytes);
			let copied = 0;
			let index = head;

			while (copied < bytes) {
				const chunk = chunks[index];
				const start = index === head ? offset : 0;
				const count = Math.min(bytes - copied, chunk.length - start);
				result.set(
					count === chunk.length ? chunk : chunk.subarray(start, start + count),
					copied,
				);
				copied += count;
				index = (index + 1) & capacityMask;
			}

			return result;
		},

		/** Consumes `bytes` from the front of the queue. */
		discard: (bytes: number): void => {
			if (bytes > totalAvailable) throw new Error("Too many bytes consumed");

			while (bytes > 0) {
				const count = Math.min(bytes, chunks[head].length - offset);
				consumeFromHead(count);
				bytes -= count;
			}
		},

		pull,
	};

	return queue;
};
