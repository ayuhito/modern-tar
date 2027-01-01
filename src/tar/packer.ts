import { isBodyless } from "./body";
import { BLOCK_SIZE, BLOCK_SIZE_MASK, USTAR_MAX_SIZE } from "./constants";
import { writeTarHeader } from "./header";
import { findUstarSplit, generatePax } from "./pax";
import type { TarHeader } from "./types";

interface TarOutput {
	// Reserve a distinct, zero-filled block for each entry header.
	nextHeaderBlock(): Uint8Array;
	/** Numbers represent runs of zero bytes. */
	write(chunk: Uint8Array | number): void;
}

// Stream consumers can transfer each header and padding buffer independently.
export const createStreamPacker = (emit: (chunk: Uint8Array) => void) =>
	createPacker({
		nextHeaderBlock: () => new Uint8Array(BLOCK_SIZE),
		write(chunk) {
			emit(typeof chunk === "number" ? new Uint8Array(chunk) : chunk);
		},
	});

export const createPacker = (output: TarOutput) => {
	let currentHeader: TarHeader | null = null;
	let bytesWritten = 0;
	let finalized = false;

	const writePadding = (size: number) => {
		const padding = -size & BLOCK_SIZE_MASK;
		if (padding) output.write(padding);
	};

	return {
		add(header: TarHeader): void {
			if (finalized) throw new Error("No new tar entries after finalize.");
			if (currentHeader !== null)
				throw new Error(
					"Previous entry must be completed before adding a new one",
				);

			// Entries without a data body have size 0.
			const size = isBodyless(header) ? 0 : header.size;

			if (!Number.isSafeInteger(size) || size < 0)
				throw new Error("Invalid tar entry size.");

			const entry = { ...header, size };
			entry.mtime ??= new Date();
			const mtime = Math.floor(entry.mtime.getTime() / 1000);
			// USTAR stores eleven unsigned octal digits. PAX carries other times.
			if (mtime < 0 || mtime > USTAR_MAX_SIZE) {
				entry.pax = { mtime: String(mtime), ...entry.pax };
				entry.mtime = new Date(0);
			}

			const split = findUstarSplit(entry.name);
			const block = writeTarHeader(entry, output.nextHeaderBlock(), split);
			const pax = generatePax(entry, split);
			if (pax) {
				const paxBlock = writeTarHeader(pax.header, output.nextHeaderBlock());
				output.write(paxBlock);
				output.write(pax.body);
				writePadding(pax.header.size);
			}
			output.write(block);

			currentHeader = entry;
			bytesWritten = 0;
		},

		// The output may retain or transfer the original buffer.
		// Validate the size before copying caller-owned bytes.
		write(chunk: Uint8Array, mode: "copy" | "direct" = "direct"): void {
			if (!currentHeader) throw new Error("No active tar entry.");

			const newTotal = bytesWritten + chunk.length;
			if (newTotal > currentHeader.size)
				throw new Error(
					`"${currentHeader.name}" exceeds given size of ${currentHeader.size} bytes.`,
				);

			bytesWritten = newTotal;
			output.write(mode === "copy" ? new Uint8Array(chunk) : chunk);
		},

		endEntry(): void {
			if (!currentHeader) throw new Error("No active entry to end.");

			if (bytesWritten !== currentHeader.size)
				throw new Error(`Size mismatch for "${currentHeader.name}".`);

			writePadding(currentHeader.size);

			currentHeader = null;
		},

		finalize(): void {
			if (finalized) throw new Error("Archive has already been finalized");
			if (currentHeader !== null)
				throw new Error("Cannot finalize while an entry is still active");

			// Two zero blocks mark the end of the archive.
			output.write(BLOCK_SIZE * 2);
			finalized = true;
		},
	};
};
