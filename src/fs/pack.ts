import * as fs from "node:fs";
import type { FileHandle } from "node:fs/promises";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { Readable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { normalizeBody } from "../tar/body";
import {
	DEFAULT_DIR_MODE,
	DEFAULT_FILE_MODE,
	DIRECTORY,
	FILE,
	LINK,
	SYMLINK,
} from "../tar/constants";
import { createStreamPacker } from "../tar/packer";
import type { TarHeader } from "../tar/types";
import { getConcurrency } from "./concurrency";
import { normalizeName } from "./path";
import type { PackOptionsFS, TarSource } from "./types";

type FileBody = { handle: FileHandle; size: number } | Uint8Array | Readable;

type JobResult = {
	header: TarHeader;
	body?: FileBody;
	hardlinkId?: string;
};

type HardlinkTarget = {
	originalName: string;
	mappedName: string;
};

const MAX_READ_SIZE = 8 * 1024 * 1024;
const BIGINT_STAT = { bigint: true } as const;
const WITH_FILE_TYPES = { withFileTypes: true } as const;

const STAT_FIELDS = [
	"dev",
	"mode",
	"nlink",
	"uid",
	"gid",
	"rdev",
	"blksize",
	"ino",
	"size",
	"blocks",
] as const;

const STAT_TIMES = ["atime", "mtime", "ctime", "birthtime"] as const;

const setStatTime = (
	stat: fs.Stats,
	field: (typeof STAT_TIMES)[number],
	ms: number,
) => {
	stat[`${field}Ms`] = ms;
	// Node 18 and 20 store dates directly instead of using getters.
	if (!(field in fs.Stats.prototype)) stat[field] = new Date(Math.round(ms));
};

// In-memory sources have no disk identity or allocation. Use the archive
// permissions plus the type bits required by the native Stats predicates.
const sourceStats = (
	header: TarHeader & { mtime: Date; uid: number; gid: number },
): fs.Stats => {
	const stat: fs.Stats = Object.create(fs.Stats.prototype);
	const directory = header.type === DIRECTORY;
	const mode =
		header.mode ?? (directory ? DEFAULT_DIR_MODE : DEFAULT_FILE_MODE);
	stat.mode =
		(mode & 0o7777) | (directory ? fs.constants.S_IFDIR : fs.constants.S_IFREG);
	stat.size = header.size;
	stat.uid = header.uid;
	stat.gid = header.gid;
	stat.nlink = 1;
	stat.dev = stat.ino = stat.rdev = stat.blocks = stat.blksize = 0;
	const ms = header.mtime.getTime();
	for (const field of STAT_TIMES) setStatTime(stat, field, ms);
	return stat;
};

// Filters get numeric Stats without another lookup. Keep exact device and
// inode values private for identity checks and hardlink matching.
const filterStats = (stat: fs.BigIntStats): fs.Stats => {
	const result: fs.Stats = Object.create(fs.Stats.prototype);
	for (const field of STAT_FIELDS) result[field] = Number(stat[field]);

	// BigInt milliseconds are truncated. Match numeric lstat() precision.
	for (const field of STAT_TIMES) {
		const ns = stat[`${field}Ns`];
		let seconds = ns / 1_000_000_000n;
		let nanos = ns % 1_000_000_000n;
		// Filesystem timestamps store a nonnegative fraction, even before 1970.
		if (nanos < 0n) {
			seconds--;
			nanos += 1_000_000_000n;
		}
		const ms = Number(seconds) * 1000 + Number(nanos) / 1_000_000;
		setStatTime(result, field, ms);
	}
	return result;
};

/**
 * @deprecated Use `packTar` instead. This function is now an alias for `packTar`.
 */
export const packTarSources = packTar;

/**
 * Pack a directory or multiple sources into a Node.js `Readable` stream containing
 * tar archive bytes. Can pack either a single directory or an array of sources
 * (files, directories, or raw content).
 *
 * @param sources - Either a directory path string or an array of {@link TarSource} objects.
 * @param options - Optional packing configuration using {@link PackOptionsFS}.
 * @returns Node.js [`Readable`](https://nodejs.org/api/stream.html#class-streamreadable) stream of tar archive bytes
 *
 * @example
 * ```typescript
 * import { packTar } from 'modern-tar/fs';
 * import { createWriteStream } from 'node:fs';
 * import { pipeline } from 'node:stream/promises';
 *
 * // Basic directory packing
 * const tarStream = packTar('/home/user/project');
 * await pipeline(tarStream, createWriteStream('project.tar'));
 *
 * // Pack multiple sources
 * const sources = [
 *   { type: 'file', source: './package.json', target: 'project/package.json' },
 *   { type: 'directory', source: './src', target: 'project/src' },
 *   { type: 'content', content: 'hello world', target: 'project/hello.txt' }
 * ];
 * const archiveStream = packTar(sources);
 * await pipeline(archiveStream, createWriteStream('project.tar'));
 *
 * // With filtering and transformation
 * const filteredStream = packTar('/my/project', {
 *   filter: (path, stats) => !path.includes('node_modules'),
 *   map: (header) => ({ ...header, uname: 'builder' }),
 *   dereference: true  // Follow symlinks
 * });
 * ```
 */
export function packTar(
	sources: readonly TarSource[] | string,
	options: PackOptionsFS = {},
): Readable {
	const concurrency = getConcurrency(options.concurrency);
	const results = new Map<number, JobResult | null>();
	// A null value is open; a Promise is already closing the handle.
	const fileHandles = new Map<FileHandle, Promise<void> | null>();
	const bodyStreams = new Set<Readable>();

	let resume: (() => void) | null = null;
	let drain: Promise<void> | null = null;
	// Notifies the writer when its next job result is ready.
	let resumeWriter: (() => void) | null = null;
	let cancelError: Error;

	const unblock = () => {
		resume?.();
		resume = null;
		drain = null;
	};
	const wakeWriter = () => {
		resumeWriter?.();
		resumeWriter = null;
	};

	const destroyBody = (body: Readable, reason: Error) => {
		bodyStreams.delete(body);
		body.destroy(reason);
	};
	const closeHandle = (handle: FileHandle) => {
		const closing = fileHandles.get(handle);
		if (closing !== null) return closing;

		const promise = handle.close().finally(() => fileHandles.delete(handle));
		fileHandles.set(handle, promise);
		return promise;
	};

	// On failure, destroy owns every outstanding handle. Closing them here
	// instead of in a read's finally keeps cleanup from masking the first error.
	const stop = async (reason: Error) => {
		for (const body of bodyStreams) destroyBody(body, reason);
		const closing = Promise.allSettled(
			[...fileHandles.keys()].map(closeHandle),
		);
		results.clear();
		wakeWriter();

		for (const result of await closing) {
			if (result.status === "rejected") throw result.reason;
		}
	};

	const stream = new Readable({
		highWaterMark: MAX_READ_SIZE,
		read: unblock,
		destroy(error, callback) {
			cancelError = error ?? AbortSignal.abort().reason;
			unblock();
			void stop(cancelError).then(
				() => callback(error),
				(closeError) => callback(error ?? closeError),
			);
		},
	});
	const onError = (error: Error) => stream.destroy(error);

	const packer = createStreamPacker((chunk) => {
		if (stream.destroyed) throw cancelError;
		if (!stream.push(chunk) && !drain) {
			drain = new Promise<void>((resolve) => {
				resume = resolve;
			});
		}
	});

	(async () => {
		// After every await or user callback, stop before acquiring resources,
		// invoking another callback, or publishing a result.
		const { dereference = false, filter, map, baseDir } = options;

		// Determine input type and resolve directory path if needed
		let directoryPath: string | undefined;
		let realBaseDir: string | undefined;

		// Create initial job queue from directory contents or provided sources.
		let jobs: TarSource[];
		if (typeof sources === "string") {
			const source = path.resolve(sources);
			directoryPath = source;
			const before = await fsp.stat(source, BIGINT_STAT);
			if (stream.destroyed) return;
			const entries = await fsp.readdir(source, WITH_FILE_TYPES);
			if (stream.destroyed) return;
			const after = await fsp.stat(source, BIGINT_STAT);
			if (stream.destroyed) return;

			jobs =
				before.dev === after.dev && before.ino === after.ino
					? entries.map((entry) => ({
							type: entry.isDirectory() ? DIRECTORY : FILE,
							source: path.join(source, entry.name),
							target: entry.name,
						}))
					: [];
		} else {
			// Snapshot the sources array to avoid mutation during processing.
			jobs = sources.map((source) => ({ ...source }));
		}

		const seenHardlinks = new Map<string, HardlinkTarget>();

		let jobIndex = 0;
		let writeIndex = 0;

		const writeStreamBody = async (body: Readable) => {
			try {
				for await (const chunk of body) {
					if (stream.destroyed) return;
					packer.write(
						chunk instanceof Uint8Array ? chunk : Buffer.from(chunk),
						"copy",
					);
					if (drain) await drain;
				}
			} finally {
				body.off("error", onError);
				bodyStreams.delete(body);
			}
		};

		const readChunk = async (handle: FileHandle, length: number) => {
			const buffer = Buffer.alloc(length);
			let offset = 0;

			while (offset < length && !stream.destroyed) {
				const { bytesRead } = await handle.read(
					buffer,
					offset,
					length - offset,
					null,
				);
				if (bytesRead === 0) break;
				offset += bytesRead;
			}

			return offset === length ? buffer : buffer.subarray(0, offset);
		};

		const writer = async () => {
			try {
				// Directory jobs enqueue children before publishing their own result.
				while (!stream.destroyed && writeIndex < jobs.length) {
					// Undefined means the job is pending; null means it was filtered out.
					const result = results.get(writeIndex);
					if (result === undefined) {
						await new Promise<void>((resolve) => {
							resumeWriter = resolve;
							schedule();
						});
						continue;
					}

					results.delete(writeIndex);

					if (result === null) {
						writeIndex++;
						continue;
					}

					// Workers prepare files concurrently, but hardlink targets must appear
					// before their references. Resolve them here in archive order
					if (result.hardlinkId) {
						const originalName = result.header.name;
						const hardlinkTarget = seenHardlinks.get(result.hardlinkId);
						if (hardlinkTarget) {
							// A later hardlink may already own a buffer or file handle because
							// workers prepare bodies before the writer knows which entry is first
							if (
								result.body &&
								!(result.body instanceof Uint8Array) &&
								!(result.body instanceof Readable)
							) {
								await closeHandle(result.body.handle);
								if (stream.destroyed) return;
							}
							result.body = undefined;
							result.header.type = LINK;
							result.header.linkname = hardlinkTarget.originalName;
							result.header.size = 0;
						}

						// Map after choosing file or link so the callback sees the final type
						if (map) result.header = map(result.header);
						if (hardlinkTarget) {
							// An unchanged link follows the target's mapped name, while a changed
							// linkname is an explicit callback override
							if (result.header.linkname === hardlinkTarget.originalName)
								result.header.linkname = hardlinkTarget.mappedName;
						} else {
							seenHardlinks.set(result.hardlinkId, {
								originalName,
								mappedName: result.header.name,
							});
						}
					}

					// Validate a ready header before refilling slots freed by earlier jobs.
					packer.add(result.header);
					schedule();
					if (drain) await drain;
					if (stream.destroyed) return;

					const { body } = result;

					if (body instanceof Uint8Array) {
						if (body.length) {
							packer.write(
								body,
								jobs[writeIndex].type === "content" ? "copy" : "direct",
							);
							if (drain) await drain;
						}
					} else if (body instanceof Readable) {
						await writeStreamBody(body);
					} else if (body) {
						const { handle, size } = body;
						let remaining = size;
						while (remaining > 0 && !stream.destroyed) {
							const length = Math.min(remaining, MAX_READ_SIZE);
							const chunk = await readChunk(handle, length);
							const bytesRead = chunk.length;
							if (stream.destroyed || bytesRead === 0) break;

							// Account for the bytes before push can detach the buffer.
							remaining -= bytesRead;
							packer.write(chunk);
							if (drain) await drain;
							if (bytesRead < length) break; // EOF
						}
						await closeHandle(handle);
					}
					if (stream.destroyed) return;
					packer.endEntry();
					if (drain) await drain;
					writeIndex++;
				}
			} catch (error) {
				// Stop scheduling before another worker can claim a queued stream.
				onError(error as Error);
			}
		};

		// Only the writer refills the window. It counts both running jobs and
		// prepared results, so a worker finishing cannot claim another stream.
		const schedule = () => {
			while (
				!stream.destroyed &&
				jobIndex < jobs.length &&
				jobIndex - writeIndex < concurrency
			) {
				const index = jobIndex++;
				processJob(jobs[index], index).catch(onError);
			}
		};

		const processJob = async (job: TarSource, index: number) => {
			let jobResult: JobResult | null = null;

			try {
				const target = normalizeName(job.target);
				if (job.type === "content" || job.type === "stream") {
					let body: FileBody | undefined;
					let size: number;
					const isDir = target.endsWith("/");

					if (job.type === "stream") {
						if ((!isDir && job.size <= 0) || (isDir && job.size !== 0))
							throw new Error(
								isDir
									? "Streams for directories must have size 0."
									: "Streams require a positive size.",
							);

						size = job.size;
					} else {
						body = await normalizeBody(job.content);
						size = body.length;
					}

					if (stream.destroyed) return;
					const header = {
						name: target,
						type: isDir ? DIRECTORY : FILE,
						size: isDir ? 0 : size,
						mode: job.mode,
						mtime: job.mtime ?? new Date(),
						uid: job.uid ?? 0,
						gid: job.gid ?? 0,
						uname: job.uname,
						gname: job.gname,
					} satisfies TarHeader;

					if (filter && !filter(target, sourceStats(header))) return;
					if (stream.destroyed) return;
					const mapped = map ? map(header) : header;
					if (stream.destroyed) return;

					if (!isDir && job.type === "stream") {
						body =
							job.content instanceof Readable
								? job.content
								: Readable.fromWeb(job.content as NodeReadableStream);
						body.once("error", onError);
						bodyStreams.add(body);
					}

					jobResult = { header: mapped, body: isDir ? undefined : body };

					return;
				}

				let source = job.source;
				let stat = await fsp.lstat(source, BIGINT_STAT);
				if (stream.destroyed) return;

				// An explicit base also constrains sources reached through ancestor links.
				if (dereference && (baseDir !== undefined || stat.isSymbolicLink())) {
					const resolvedSource = await fsp.realpath(source);
					if (stream.destroyed) return;

					// `realpath` follows the whole symlink chain. Compare the final
					// target against a real base.
					realBaseDir ??= await fsp.realpath(
						baseDir ?? directoryPath ?? process.cwd(),
					);
					if (stream.destroyed) return;
					const relativeToBase = path.relative(realBaseDir, resolvedSource);
					if (
						relativeToBase === ".." ||
						// biome-ignore lint/style/useTemplate: Smaller minified output.
						relativeToBase.startsWith(".." + path.sep) ||
						path.isAbsolute(relativeToBase)
					) {
						return; // Skip and do no further work.
					}

					if (stat.isSymbolicLink()) {
						source = resolvedSource;
						stat = await fsp.lstat(source, BIGINT_STAT);
						// If the resolved target became a symlink again, avoid following a
						// second mutable path chain.
						if (stat.isSymbolicLink()) return;
					}
				}

				if (stream.destroyed) return;
				if (filter && !filter(job.source, filterStats(stat))) return;
				if (stream.destroyed) return;

				// Cast bigint fields to number where safe.
				let header: TarHeader = {
					name: target,
					size: 0,
					// stat.mode combines permission bits with bits that identify the filesystem
					// entry type. TAR stores the type separately, so 0o7777 keeps only rwx,
					// setuid, setgid, and sticky bits
					mode: (job.mode ?? Number(stat.mode)) & 0o7777,
					mtime:
						job.mtime === undefined
							? stat.mtime
							: new Date(job.mtime.getTime()),
					uid: job.uid ?? Number(stat.uid),
					gid: job.gid ?? Number(stat.gid),
					uname: job.uname,
					gname: job.gname,
					type: FILE, // Default type
				};

				let body: FileBody | undefined;
				let hardlinkId: string | undefined;
				if (stat.isDirectory()) {
					header.type = DIRECTORY;
					header.name = target.endsWith("/") ? target : `${target}/`;

					// Enqueue children for processing.
					try {
						const entries = await fsp.readdir(source, WITH_FILE_TYPES);
						if (stream.destroyed) return;
						const after = await fsp.lstat(source, BIGINT_STAT);

						if (
							stream.destroyed ||
							!after.isDirectory() ||
							stat.dev !== after.dev ||
							stat.ino !== after.ino
						)
							return;

						for (const d of entries) {
							jobs.push({
								type: d.isDirectory() ? DIRECTORY : FILE,
								source: path.join(source, d.name),
								target: `${header.name}${d.name}`, // Reuse normalized parent path.
								mtime: job.mtime,
								uid: job.uid,
								gid: job.gid,
								uname: job.uname,
								gname: job.gname,
								mode: job.mode,
							});
						}
					} catch (error) {
						const code = (error as NodeJS.ErrnoException).code;
						if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
					}
				} else if (stat.isSymbolicLink()) {
					// Store the link itself, not the target file.
					header.type = SYMLINK;
					header.linkname = await fsp.readlink(job.source);
				} else if (stat.isFile()) {
					header.size = Number(stat.size);
					// On Windows, libuv reports device 0 when the volume ID is unavailable,
					// and ReFS reports inode -1 when its 128-bit ID cannot fit in 64 bits.
					// Store the full file rather than link files with an ambiguous identity.
					if (
						stat.nlink > 1n &&
						(process.platform !== "win32" ||
							(stat.dev !== 0n && stat.ino !== -1n))
					) {
						// stat.ino is unique only within stat.dev. BigInt interpolation keeps
						// both values exact and the separator makes the pair unambiguous
						hardlinkId = `${stat.dev}:${stat.ino}`;
					}

					let handle: FileHandle | undefined;
					let after: fs.BigIntStats | undefined;
					try {
						if (header.size === 0) {
							// Empty files need a second identity check, but no descriptor.
							after = await fsp.lstat(source, BIGINT_STAT);
						} else {
							handle = await fsp.open(source, fs.constants.O_NOFOLLOW ?? 0);
							fileHandles.set(handle, null);
						}
					} catch (error) {
						const code = (error as NodeJS.ErrnoException).code;
						if (code === "ELOOP" || code === "ENOENT") return;
						throw error;
					}

					// Revalidate the opened descriptor, not the path. An open can
					// also finish after cancellation has closed the other handles.
					if (handle && !stream.destroyed)
						after = await handle.stat(BIGINT_STAT);
					if (
						stream.destroyed ||
						!after?.isFile() ||
						stat.dev !== after.dev ||
						stat.ino !== after.ino
					) {
						if (handle) await closeHandle(handle);
						return;
					}

					if (handle) {
						if (header.size < 32 * 1024) {
							body = await readChunk(handle, header.size);
							await closeHandle(handle);
						} else {
							// The writer closes the handle after streaming the body.
							body = { handle, size: header.size };
						}
					}
				} else {
					return; // Skip unsupported file types (sockets, FIFOs, etc.)
				}

				if (stream.destroyed) return;
				// Defer mapping hardlink candidates until the ordered writer knows
				// whether each entry is the target or a link
				if (!hardlinkId && map) header = map(header);
				jobResult = { header, body, hardlinkId };
			} catch (error) {
				// Stop before finally can publish a failed job as filtered, or
				// another worker can start the next queued stream.
				onError(error as Error);
			} finally {
				if (stream.destroyed) {
					if (jobResult?.body instanceof Readable)
						destroyBody(jobResult.body, cancelError);
					else if (jobResult?.body && !(jobResult.body instanceof Uint8Array))
						await closeHandle(jobResult.body.handle);
				} else {
					results.set(index, jobResult);
					if (index === writeIndex) wakeWriter();
				}
			}
		};

		await writer();

		// Finalize the packer to write end-of-archive blocks.
		if (!stream.destroyed) {
			packer.finalize();
			stream.push(null);
		}
	})().catch(onError);

	return stream;
}
