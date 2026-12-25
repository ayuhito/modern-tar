import { cpus } from "node:os";
import { Writable } from "node:stream";
import { transformHeader } from "../tar/options";
import { createUnpacker } from "../tar/unpacker";
import { createOperationQueue } from "./concurrency";
import type { FileSink } from "./file-sink";
import { createFileSink } from "./file-sink";
import { createPathCache } from "./path-cache";
import type { UnpackOptionsFS } from "./types";

/**
 * Extract a tar archive to a directory.
 *
 * Returns a Node.js [`Writable`](https://nodejs.org/api/stream.html#class-streamwritable)
 * stream to pipe tar archive bytes into. Files, directories, symlinks, and hardlinks
 * are written to the filesystem with correct permissions and timestamps.
 *
 * @param directoryPath - Path to directory where files will be extracted
 * @param options - Optional extraction configuration
 * @returns Node.js [`Writable`](https://nodejs.org/api/stream.html#class-streamwritable) stream to pipe tar archive bytes into
 *
 * @example
 * ```typescript
 * import { unpackTar } from 'modern-tar/fs';
 * import { createReadStream } from 'node:fs';
 * import { pipeline } from 'node:stream/promises';
 *
 * // Basic extraction
 * const tarStream = createReadStream('project.tar');
 * const extractStream = unpackTar('/output/directory');
 * await pipeline(tarStream, extractStream);
 *
 * // Extract with path manipulation and filtering
 * const advancedStream = unpackTar('/output', {
 *   strip: 1,  // Remove first path component
 *   filter: (header) => header.type === 'file' && header.name.endsWith('.js'),
 *   map: (header) => ({ ...header, mode: 0o644 })
 * });
 * await pipeline(createReadStream('archive.tar'), advancedStream);
 * ```
 */
export function unpackTar(
	directoryPath: string,
	options: UnpackOptionsFS = {},
): Writable {
	const unpacker = createUnpacker(options);
	const concurrency = options.concurrency || cpus().length || 8;
	const opQueue = createOperationQueue(concurrency);
	let cancelError: Error | undefined;

	// A clean destroy can happen while the destination is being initialized.
	const isCancelled = (): boolean => writable.destroyed;
	const pathCache = createPathCache(
		directoryPath,
		options,
		opQueue,
		concurrency,
		isCancelled,
	);

	// Destruction must wait for any link verification already in progress.
	let linkWork: Promise<void> | undefined;

	// Track current file stream across write() calls for handling backpressure
	let currentFileStream: FileSink | null = null;
	// File closes overlap parsing, so cancellation must own detached sinks too.
	const fileStreams = new Set<FileSink>();
	let canWrite = true;
	const writeCurrent = (chunk: Uint8Array) => {
		// biome-ignore lint/style/noNonNullAssertion: Called only while a file entry is active.
		canWrite = currentFileStream!.write(chunk);
		return canWrite;
	};
	const onFileError = (err: Error) => {
		if (!writable.destroyed) writable.destroy(err);
	};
	const closeCurrent = () => {
		// biome-ignore lint/style/noNonNullAssertion: Called only while a file entry is active.
		const stream = currentFileStream!;
		currentFileStream = null;
		opQueue
			.add(() => stream.end())
			.then(
				() => fileStreams.delete(stream),
				(err) => {
					fileStreams.delete(stream);
					onFileError(err);
				},
			);
	};

	const writable = new Writable({
		async write(chunk, _, cb) {
			// File opens overlap within this write. Every exit reaches `finally`,
			// which waits for them to settle before calling `cb`.
			// biome-ignore lint/suspicious/noConfusingVoidType: Promise<void> resolves with undefined at runtime.
			let pendingFileOpens: Promise<Error | void>[] | undefined;
			let writeError: Error | undefined;
			try {
				if (!currentFileStream && unpacker.discardBody(chunk.length)) return;

				// Partial headers and queued disk writes can outlive the write callback.
				unpacker.write(new Uint8Array(chunk));

				while (true) {
					// Resume a partial entry or consume one opened in this write.
					if (currentFileStream) {
						while (!unpacker.isBodyComplete()) {
							if (!unpacker.available()) return;
							unpacker.streamBody(writeCurrent);
							if (!canWrite) await currentFileStream.waitDrain();
						}

						if (!unpacker.skipPadding()) return;
						closeCurrent();
					} else if (!unpacker.skipEntry()) {
						return;
					}

					const header = unpacker.readHeader();
					if (!header) return;

					const transformedHeader = transformHeader(
						header,
						options,
						isCancelled,
					);
					if (cancelError) return;
					if (!transformedHeader) continue;

					const outPath = await opQueue.add(() =>
						pathCache.preparePath(transformedHeader),
					);
					if (cancelError) return;

					// Only file entries return a path for streaming.
					if (outPath) {
						// Strip SUID/SGID/Sticky bits from header mode for security (limit to 0o777).
						const safeMode =
							transformedHeader.mode === undefined
								? undefined
								: transformedHeader.mode & 0o777;

						currentFileStream = createFileSink(
							outPath,
							{
								mode: options.fmode ?? safeMode,
								mtime: transformedHeader.mtime ?? undefined,
							},
							onFileError,
						);
						fileStreams.add(currentFileStream);
						(pendingFileOpens ??= []).push(
							currentFileStream.waitDrain().catch((error: Error) => error),
						);
					}
				}
			} catch (err) {
				writeError = err as Error;
			} finally {
				const openError = pendingFileOpens
					? (await Promise.all(pendingFileOpens)).find((error) => error)
					: undefined;
				cb(cancelError ?? openError ?? writeError);
			}
		},

		async final(cb) {
			try {
				// Close out remaining buffered data and flush the async operation queue.
				unpacker.end();
				unpacker.finish();
				// Non-strict archives may end mid-entry, so flush the bytes received.
				if (currentFileStream) closeCurrent();
				// Ensure all paths are prepared before cleanup.
				await pathCache.ready();
				// Wait for all file ops to complete.
				await opQueue.onIdle();
				if (cancelError) throw cancelError;
				// Validate symlink targets after all archive-created symlinks exist.
				linkWork = pathCache.checkSymlinks();
				await linkWork;
				if (!cancelError) {
					linkWork = pathCache.applyLinks();
					await linkWork;
				}
				cb(cancelError);
			} catch (err) {
				cb(cancelError ?? (err as Error));
			}
		},

		destroy(error, callback) {
			if (writable.writableFinished) return callback(error);
			const hasWork =
				fileStreams.size > 0 ||
				writable.writableLength > 0 ||
				writable.writableEnded;
			if (error || hasWork) {
				cancelError = error ?? (AbortSignal.abort().reason as Error);
				for (const stream of fileStreams) stream.destroy(cancelError);
				fileStreams.clear();
				currentFileStream = null;
			}

			// Wait for mandatory cleanup, but don't mask the original error.
			void (linkWork ?? pathCache.checkSymlinks()).then(
				() => callback(cancelError),
				(err) => callback(cancelError ?? err),
			);
		},
	});

	return writable;
}
