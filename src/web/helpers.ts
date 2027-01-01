import { isBodyless, normalizeBody } from "../tar/body";
import { BLOCK_SIZE } from "../tar/constants";
import { transformHeader } from "../tar/options";
import { createPacker } from "../tar/packer";
import type { UnpackOptions } from "../tar/types";
import { createUnpacker } from "../tar/unpacker";
import {
	checkChunk,
	concatChunks,
	fixedChunk,
	readChunks,
} from "./stream-utils";
import type { ParsedTarEntryWithData, TarEntry } from "./types";

const HEADERS_PER_BATCH = 128; // 64 KiB

const createArchiveBuffer = (entryCount: number) => {
	const chunks: Uint8Array[] = [];
	const offsets: number[] = [];
	let length = 0;

	// Batch headers without allocating for the entire archive up front.
	const batchSize = Math.min(entryCount || 1, HEADERS_PER_BATCH) * BLOCK_SIZE;
	let headers = new ArrayBuffer(batchSize);
	let headerOffset = 0;

	return {
		nextHeaderBlock() {
			if (headerOffset === headers.byteLength) {
				headers = new ArrayBuffer(batchSize);
				headerOffset = 0;
			}

			const block = new Uint8Array(headers, headerOffset, BLOCK_SIZE);
			headerOffset += BLOCK_SIZE;
			return block;
		},

		write(chunk: Uint8Array | number) {
			// The final array is zero-filled, so padding and EOF need no copies.
			if (typeof chunk === "number") {
				length += chunk;
				return;
			}

			const bytes = fixedChunk(chunk);
			chunks.push(bytes);
			offsets.push(length);
			length += bytes.length;
		},

		toUint8Array() {
			const archive = new Uint8Array(length);
			for (let i = 0; i < chunks.length; i++)
				archive.set(chunks[i], offsets[i]);
			return archive;
		},
	};
};

/**
 * Packs an array of tar entries into a single `Uint8Array` buffer.
 *
 * For streaming scenarios or large archives, use {@link createTarPacker} instead.
 *
 * @param entries - Array of tar entries with headers and optional bodies
 * @returns A `Promise` that resolves to the complete tar archive as a Uint8Array
 * @example
 * ```typescript
 * import { packTar } from 'modern-tar';
 *
 * const entries = [
 *   {
 *     header: { name: "hello.txt", size: 5, type: "file" },
 *     body: "hello"
 *   },
 *   {
 *     header: { name: "data.json", size: 13, type: "file" },
 *     body: new Uint8Array([123, 34, 116, 101, 115, 116, 34, 58, 116, 114, 117, 101, 125]) // {"test":true}
 *   },
 *   {
 *     header: { name: "folder/", type: "directory", size: 0 }
 *   }
 * ];
 *
 * const tarBuffer = await packTar(entries);
 *
 * // Save to file or upload
 * await fetch('/api/upload', {
 *   method: 'POST',
 *   body: tarBuffer,
 *   headers: { 'Content-Type': 'application/x-tar' }
 * });
 * ```
 */
export async function packTar(
	entries: readonly (TarEntry | ParsedTarEntryWithData)[],
): Promise<Uint8Array<ArrayBuffer>> {
	const output = createArchiveBuffer(entries.length);
	const packer = createPacker(output);

	const writeBody = (chunk: Uint8Array) => {
		checkChunk(chunk);
		if (chunk.length) packer.write(chunk);
	};

	for (const entry of entries) {
		packer.add(entry.header);

		const body =
			"body" in entry ? entry.body : (entry as ParsedTarEntryWithData).data;

		if (body instanceof Uint8Array) {
			writeBody(body);
		} else if (body instanceof ReadableStream || body instanceof Blob) {
			await readChunks(body instanceof Blob ? body.stream() : body, writeBody);
		} else if (body) {
			let chunk: Uint8Array;
			try {
				chunk = await normalizeBody(body);
			} catch {
				throw new TypeError(
					`Unsupported content type for entry "${entry.header.name}".`,
				);
			}

			writeBody(chunk);
		}

		packer.endEntry();
	}

	packer.finalize();
	return output.toUint8Array();
}

/**
 * Extracts entries and their data from a tar archive.
 * If the last file is truncated, `data` contains the available bytes and
 * `header.size` retains the declared size. Strict mode rejects truncated archives.
 *
 * For streaming scenarios or large archives, use {@link createTarDecoder} instead.
 *
 * @param archive - Archive bytes or a stream of archive chunks
 * @param options - Optional extraction configuration
 * @returns A `Promise` that resolves to an array of entries with buffered data
 * @example
 * ```typescript
 * import { unpackTar } from 'modern-tar';
 *
 * // From a file upload or fetch
 * const response = await fetch('/api/archive.tar');
 * const tarBuffer = await response.arrayBuffer();
 *
 * const entries = await unpackTar(tarBuffer);
 * for (const entry of entries) {
 *   if (entry.data) {
 *     console.log(`File: ${entry.header.name}, Size: ${entry.data.length} bytes`);
 *     const content = new TextDecoder().decode(entry.data);
 *     console.log(`Content: ${content}`);
 *   } else {
 *     console.log(`${entry.header.type}: ${entry.header.name}`);
 *   }
 * }
 * ```
 * @example
 * ```typescript
 * // From a Uint8Array with options
 * const tarData = new Uint8Array([...]); // your tar data
 * const entries = await unpackTar(tarData, {
 *   strip: 1,
 *   filter: (header) => header.name.endsWith('.txt'),
 *   map: (header) => ({ ...header, name: header.name.toLowerCase() })
 * });
 *
 * // Process filtered files
 * for (const file of entries) {
 *   if (file.data) {
 *     console.log(new TextDecoder().decode(file.data));
 *   }
 * }
 * ```
 */
export async function unpackTar(
	archive: ArrayBuffer | Uint8Array | ReadableStream<Uint8Array>,
	options: UnpackOptions = {},
): Promise<ParsedTarEntryWithData[]> {
	const unpacker = createUnpacker(options);
	const results: ParsedTarEntryWithData[] = [];
	const chunks: Uint8Array[] = [];
	let current: ParsedTarEntryWithData | undefined;
	let length = 0;

	const collect = (chunk: Uint8Array) => {
		chunks.push(chunk);
		return true;
	};

	// Allocate from received bytes, never from an untrusted size in the header.
	const closeBody = (entry: ParsedTarEntryWithData) => {
		entry.data = concatChunks(chunks, length);
		chunks.length = 0;
		length = 0;
		current = undefined;
	};

	const consume = (bytes: Uint8Array) => {
		unpacker.write(bytes);

		while (true) {
			if (current) {
				length += unpacker.streamBody(collect);
				if (!unpacker.isBodyComplete()) return;
				closeBody(current);
			}

			// Discard filtered bodies and any remaining padding before the next header.
			if (!unpacker.skipEntry()) return;

			const header = unpacker.readHeader();
			if (header == null) return;

			const mapped = transformHeader(header, options);
			if (!mapped) continue;

			const entry = { header: mapped };
			results.push(entry);
			if (!isBodyless(mapped)) current = entry;
		}
	};

	if (archive instanceof ReadableStream) await readChunks(archive, consume);
	else
		consume(archive instanceof Uint8Array ? archive : new Uint8Array(archive));

	unpacker.finish();
	if (current) closeBody(current);

	return results;
}
