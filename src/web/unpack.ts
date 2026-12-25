import type { DecoderOptions } from "../tar/types";
import { createUnpacker } from "../tar/unpacker";
import type { ParsedTarEntry } from "./types";

const BUFFER_LIMIT = 1024 * 1024;
const RESUME_LIMIT = BUFFER_LIMIT / 2;

/**
 * Create a readable/writable stream pair that parses tar bytes into entries.
 *
 * @param options - Optional configuration for the decoder using {@link DecoderOptions}.
 * @returns A readable/writable pair that converts tar archive bytes to {@link ParsedTarEntry} objects.
 * @example
 * ```typescript
 * import { createTarDecoder } from 'modern-tar';
 *
 * const decoder = createTarDecoder({ strict: true });
 * const entriesStream = tarStream.pipeThrough(decoder);
 *
 * for await (const entry of entriesStream) {
 *  console.log(`Entry: ${entry.header.name}`);
 *
 *  const shouldSkip = entry.header.name.endsWith('.md');
 *  if (shouldSkip) {
 *   // You MUST drain the body with cancel() to proceed to the next entry or read it fully,
 * 	 // otherwise the stream will stall.
 *   await entry.body.cancel();
 *   continue;
 *  }
 *
 *  const reader = entry.body.getReader();
 *  while (true) {
 * 	 const { done, value } = await reader.read();
 * 	 if (done) break;
 * 	 processChunk(value);
 *  }
 * }
 */
export function createTarDecoder(options: DecoderOptions = {}): {
	readable: ReadableStream<ParsedTarEntry>;
	writable: WritableStream<Uint8Array>;
} {
	const unpacker = createUnpacker(options);
	const strict = options.strict ?? false;

	// Drives the outer stream of ParsedTarEntry objects.
	let controller: ReadableStreamDefaultController<ParsedTarEntry> | null = null;
	// Points at the currently active entry body stream.
	let bodyController: ReadableStreamDefaultController<Uint8Array> | null = null;
	let pumping = false;
	let blocked = false;
	let input: WritableStreamDefaultController;
	let drain:
		| { resolve: () => void; reject: (reason: unknown) => void }
		| undefined;
	let sourceEnded = false;

	const unblock = () => {
		drain?.resolve();
		drain = undefined;
	};

	const closeBody = () => {
		bodyController?.close();
		bodyController = null;
	};

	const fail = (reason: unknown) => {
		if (!controller) return;
		bodyController?.error(reason);
		bodyController = null;
		controller.error(reason);
		controller = null;

		// A pull can discover invalid data while the source is idle or blocked.
		// Error the writable and reject any write already in progress.
		input.error(reason);
		drain?.reject(reason);
		drain = undefined;
	};

	const pump = () => {
		if (pumping || !controller) return;
		blocked = false;
		pumping = true;

		try {
			while (true) {
				if (unpacker.isEntryActive()) {
					if (sourceEnded) {
						// Strict mode rejects truncation in finish(). Otherwise let
						// the reader drain every fragment received before input ended.
						if (!unpacker.available()) break;
						if (strict && !unpacker.canFinish()) break;
					}

					const body = bodyController;
					if (!body) {
						if (!unpacker.skipEntry()) break;
						continue;
					}

					if ((body.desiredSize ?? 1) <= 0) {
						blocked = true;
						break;
					}

					const fed = unpacker.streamBody((chunk) => {
						body.enqueue(chunk);
						return (body.desiredSize ?? 1) > 0;
					});

					if (!unpacker.isBodyComplete()) {
						if (fed === 0) break;
						continue;
					}

					closeBody();
					if (!unpacker.skipPadding()) break;
				} else {
					if ((controller.desiredSize ?? 0) < 0) {
						blocked = true;
						break;
					}

					const header = unpacker.readHeader();
					if (header == null) break;

					let entryController: ReadableStreamDefaultController<Uint8Array>;
					controller.enqueue({
						header,
						body: new ReadableStream({
							start(c) {
								if (header.size === 0) c.close();
								else {
									entryController = c;
									bodyController = c;
								}
							},
							pull: pump,
							cancel() {
								// A queued body can be cancelled after the next entry has started.
								if (bodyController !== entryController) return;

								bodyController = null;
								pump();
							},
						}),
					});
				}
			}

			// Even after the EOF blocks, strict mode must check any later writes.
			if (sourceEnded && !blocked) {
				unpacker.finish();
				closeBody();
				controller.close();
				controller = null;
			}
		} catch (error) {
			fail(error);
			throw error;
		} finally {
			pumping = false;
		}

		if (drain && (!blocked || unpacker.available() < RESUME_LIMIT)) unblock();
	};

	return {
		readable: new ReadableStream<ParsedTarEntry>(
			{
				start(c) {
					controller = c;
				},
				pull: pump,
				cancel(reason) {
					if (reason === undefined) {
						closeBody();
						reason = new DOMException(
							"The operation was aborted.",
							"AbortError",
						);
					}
					fail(reason);
				},
			},
			{
				// Memory management is managed by the unpacker, but HWM 2 does perform a bit better when working
				// with many small entries.
				highWaterMark: 2,
			},
		),

		writable: new WritableStream<Uint8Array>({
			start(controller) {
				input = controller;
			},
			write(chunk) {
				try {
					unpacker.write(chunk);
					pump();
					if (!blocked || unpacker.available() < BUFFER_LIMIT) return;

					// Without an abort signal a pending write could hang forever.
					// Keep the same buffer limit on older streams implementations.
					const { signal } = input;
					if (!signal)
						throw new Error("Decoder buffer full without abort signal.");
					signal.onabort ??= unblock;
					return new Promise<void>((resolve, reject) => {
						drain = { resolve, reject };
					});
				} catch (error) {
					fail(error);
					throw error;
				}
			},

			close() {
				sourceEnded = true;
				unpacker.end();
				pump();
			},

			abort: fail,
		}),
	};
}
