import { isBodyless, normalizeBody } from "../tar/body";
import { BLOCK_SIZE } from "../tar/constants";
import { transformHeader } from "../tar/options";
import { createTarPacker as createPacker } from "../tar/packer";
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
	// Collect bytes directly. Only streamed bodies need a reader.
	const chunks: Uint8Array[] = [];
	let length = 0;

	const packer = createPacker((chunk) => {
		const bytes = fixedChunk(chunk);
		chunks.push(bytes);
		length += bytes.length;
	}, new Uint8Array(BLOCK_SIZE));

	const write = (chunk: Uint8Array) => {
		checkChunk(chunk);
		if (chunk.length) packer.write(chunk);
	};

	// Each header needs its own zeroed block until the archive is concatenated.
	const batchSize =
		Math.min(entries.length || 1, HEADERS_PER_BATCH) * BLOCK_SIZE;
	let headers = new Uint8Array(batchSize);
	let offset = 0;

	for (const entry of entries) {
		if (offset === headers.length) {
			headers = new Uint8Array(batchSize);
			offset = 0;
		}
		packer.add(entry.header, headers.subarray(offset, offset + BLOCK_SIZE));
		offset += BLOCK_SIZE;

		const body =
			"body" in entry ? entry.body : (entry as ParsedTarEntryWithData).data;

		if (body instanceof ReadableStream || body instanceof Blob) {
			await readChunks(body instanceof Blob ? body.stream() : body, write);
		} else if (body) {
			let chunk: Uint8Array;
			try {
				chunk = body instanceof Uint8Array ? body : await normalizeBody(body);
			} catch {
				throw new TypeError(
					`Unsupported content type for entry "${entry.header.name}".`,
				);
			}

			write(chunk);
		}

		packer.endEntry();
	}

	packer.finalize();
	return concatChunks(chunks, length);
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
