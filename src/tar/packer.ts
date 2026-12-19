import { isBodyless } from "./body";
import { BLOCK_SIZE, BLOCK_SIZE_MASK, USTAR_MAX_SIZE } from "./constants";
import { writeHeaderBlocks } from "./header";
import type { TarHeader } from "./types";

export const createTarPacker = (
	onData: (chunk: Uint8Array) => void,
	padding?: Uint8Array,
) => {
	let currentHeader: TarHeader | null = null;
	let bytesWritten = 0;
	let finalized = false;

	return {
		add(
			header: TarHeader,
			block: Uint8Array = new Uint8Array(BLOCK_SIZE),
		): void {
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

			writeHeaderBlocks(entry, onData, block);

			currentHeader = entry;
			bytesWritten = 0;
		},

		write(chunk: Uint8Array): void {
			if (!currentHeader) throw new Error("No active tar entry.");

			const newTotal = bytesWritten + chunk.length;
			if (newTotal > currentHeader.size)
				throw new Error(
					`"${currentHeader.name}" exceeds given size of ${currentHeader.size} bytes.`,
				);

			bytesWritten = newTotal;
			onData(chunk);
		},

		endEntry(): void {
			if (!currentHeader) throw new Error("No active entry to end.");

			if (bytesWritten !== currentHeader.size)
				throw new Error(`Size mismatch for "${currentHeader.name}".`);

			// Add padding to reach 512-byte boundary.
			const paddingSize = -currentHeader.size & BLOCK_SIZE_MASK;

			// Only the buffered helper can reuse padding: streaming consumers own their chunks.
			if (paddingSize > 0)
				onData(
					padding?.subarray(0, paddingSize) ?? new Uint8Array(paddingSize),
				);

			// Reset state.
			currentHeader = null;
			bytesWritten = 0;
		},

		finalize(): void {
			if (finalized) throw new Error("Archive has already been finalized");
			if (currentHeader !== null)
				throw new Error("Cannot finalize while an entry is still active");

			// Write two 512-byte zero blocks to mark end of archive
			// The consumer can transfer or mutate any emitted buffer.
			onData(new Uint8Array(BLOCK_SIZE * 2));
			finalized = true;
		},
	};
};
