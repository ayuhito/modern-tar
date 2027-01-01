import { isBodyless } from "./body";
import { createChunkQueue } from "./chunk-queue";
import { BLOCK_SIZE, BLOCK_SIZE_MASK, DIRECTORY, FILE } from "./constants";
import {
	applyOverrides,
	getMetaParser,
	type HeaderOverrides,
	parseUstarHeader,
} from "./header";
import type { DecoderOptions, TarHeader } from "./types";

const MAX_META_SIZE = 8 * 1024 * 1024;
const MAX_GLOBAL_PAX_KEYS = 512;

export const createUnpacker = (options: DecoderOptions = {}) => {
	const strict = options.strict ?? false;
	const { available, peek, push, discard, pull } = createChunkQueue();

	let ended = false;
	let eof = false;

	let currentEntry: {
		remaining: number;
		padding: number;
	} | null = null;

	let globalOverrides: HeaderOverrides | undefined;
	let localOverrides: HeaderOverrides | undefined;

	const unpacker = {
		isEntryActive: (): boolean => currentEntry !== null,

		/** Checks if the body of the current entry has been fully consumed. */
		isBodyComplete: (): boolean =>
			!currentEntry || currentEntry.remaining === 0,

		/** Skip an incoming chunk only if it contains nothing but current body bytes. */
		discardBody(length: number): boolean {
			if (!currentEntry || available() || length > currentEntry.remaining)
				return false;

			currentEntry.remaining -= length;
			return true;
		},

		/** Whether the buffered bytes are sufficient to finish the current entry. */
		canFinish: (): boolean =>
			!currentEntry ||
			available() >= currentEntry.remaining + currentEntry.padding,

		/** Number of bytes currently buffered. */
		available,

		/** Add data to the internal buffer. */
		write(chunk: Uint8Array): void {
			if (ended) throw new Error("Archive already ended.");
			if (eof) {
				if (strict) checkPadding(chunk);
				return;
			}
			push(chunk);
		},

		/** Signal that no more data will be written. */
		end(): void {
			ended = true;
		},

		/**
		 * Tries to read and parse the next header from the queue.
		 * Returns a TarHeader if successful, null if more data is needed,
		 * or undefined if the stream has ended.
		 */
		readHeader(): TarHeader | null | undefined {
			if (currentEntry)
				throw new Error("Cannot read header while an entry is active");
			if (eof) return undefined;

			while (true) {
				const headerBlock = peek(BLOCK_SIZE);
				if (!headerBlock) break;

				if (isZeroBlock(headerBlock)) {
					// A valid EOF requires two consecutive zero blocks.
					const eofBlock = peek(BLOCK_SIZE * 2);
					if (!eofBlock) break;

					if (isZeroBlock(eofBlock.subarray(BLOCK_SIZE))) {
						discard(BLOCK_SIZE * 2);
						eof = true;
						// Discard bytes already buffered after EOF without copying them.
						if (strict) pull(available(), checkPadding);
						else discard(available());
						return undefined;
					}

					if (strict) throw new Error("Invalid tar header.");
					discard(BLOCK_SIZE); // Skip single zero block.
					continue;
				}

				// A malformed header leaves the next entry boundary unknown.
				const internalHeader = parseUstarHeader(headerBlock, strict);

				// Check if it's a meta-header (like PAX or GNU long names).
				const metaParser = getMetaParser(internalHeader.type);
				if (metaParser) {
					if (internalHeader.size > MAX_META_SIZE) {
						throw new Error("Tar metadata entry exceeds maximum size.");
					}

					const paddedSize =
						internalHeader.size + (-internalHeader.size & BLOCK_SIZE_MASK);

					if (available() < BLOCK_SIZE + paddedSize) break;

					// Consume the meta header and its body, then apply the metadata.
					discard(BLOCK_SIZE);
					const metaBlock = peek(internalHeader.size) as Uint8Array;
					discard(paddedSize);
					const overrides = metaParser(metaBlock);

					// An intervening metadata header ends a local PAX override.
					// GNU long names and link targets can span multiple headers.
					if (localOverrides?.pax) localOverrides = undefined;

					if (internalHeader.type === "pax-global-header") {
						if (overrides.pax) {
							if (Object.keys(overrides.pax).length > MAX_GLOBAL_PAX_KEYS)
								throw new Error("Too many global attributes.");

							// Each entry gets its own copy. Cloning a plain object is faster
							// than cloning the parser's null-prototype map each time.
							overrides.pax = { ...overrides.pax };
						}

						globalOverrides ??= {};
						Object.assign(globalOverrides, overrides);
					} else if (localOverrides) {
						Object.assign(localOverrides, overrides);
					} else {
						localOverrides = overrides;
					}
					continue;
				}

				discard(BLOCK_SIZE);

				// Apply prefixes from USTAR and any overrides from meta-headers.
				const header: TarHeader = internalHeader;
				if (internalHeader.prefix)
					header.name = `${internalHeader.prefix}/${header.name}`;

				// Local attributes override globals for this entry only.
				if (globalOverrides) applyOverrides(header, globalOverrides);
				if (localOverrides) {
					applyOverrides(header, localOverrides);
					localOverrides = undefined;
				}

				let archiveSize = header.size;
				if (isBodyless(header)) {
					archiveSize = 0;
					header.size = 0;
				} else if (header.name.endsWith("/") && header.type === FILE) {
					header.type = DIRECTORY;
					header.size = 0;
				}

				// Set up state for body processing.
				currentEntry = {
					remaining: archiveSize,
					padding: -archiveSize & BLOCK_SIZE_MASK,
				};

				return header;
			}

			// A partial header, metadata body or EOF marker needs more input.
			if (!ended) return null;
			if (strict && available() > 0)
				throw new Error("Tar archive is truncated.");
			return undefined;
		},

		/** Streams the body of the current entry to a callback. */
		streamBody(callback: (chunk: Uint8Array) => boolean): number {
			if (!currentEntry) return 0;

			const fed = pull(currentEntry.remaining, callback);
			currentEntry.remaining -= fed;
			return fed;
		},

		/**
		 * Skips the remaining padding for the current entry.
		 * Returns true if padding was fully skipped, false if more data is needed.
		 */
		skipPadding(): boolean {
			if (!currentEntry) return true;

			if (currentEntry.remaining > 0)
				throw new Error("Body not fully consumed");

			// Not enough data for padding.
			if (available() < currentEntry.padding) return false;

			// Consume the padding.
			discard(currentEntry.padding);

			currentEntry = null;
			return true;
		},

		/**
		 * Discards the current entry's body and its padding.
		 *
		 * Returns true when the full entry has been skipped, false if more
		 * data is required.
		 */
		skipEntry(): boolean {
			if (!currentEntry) return true;

			const count = Math.min(currentEntry.remaining, available());
			discard(count);
			currentEntry.remaining -= count;

			return currentEntry.remaining === 0 && unpacker.skipPadding();
		},

		/** Check completion after buffered input has been processed. */
		finish() {
			if (strict && !eof) throw new Error("Tar archive is truncated.");
		},
	};

	return unpacker;
};

const isZeroBlock = (block: Uint8Array): boolean => {
	for (let i = 0; i < block.length; i++) {
		if (block[i] !== 0) return false;
	}
	return true;
};

const checkPadding = (chunk: Uint8Array): boolean => {
	if (!isZeroBlock(chunk)) throw new Error("Invalid EOF.");
	return true;
};
