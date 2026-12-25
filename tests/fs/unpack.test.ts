import * as path from "node:path";
import { Readable, type Writable } from "node:stream";
import { finished, pipeline } from "node:stream/promises";
import { setImmediate as nextTurn } from "node:timers/promises";
import { afterEach, describe, expect, vi } from "vitest";
import { it } from "../helpers/test";

// Mock fs/promises to control filesystem races.
const originalFs =
	await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
let mkdirDelay: Promise<void> | null = null;
let releaseMkdir: (() => void) | null = null;
let startDelayedMkdir: (() => void) | null = null;
let finishDelayedMkdir: (() => void) | null = null;
let afterSymlinkRm: (() => Promise<void>) | null = null;
let beforeLink: (() => Promise<void>) | null = null;
let afterLinkExists: (() => Promise<void>) | null = null;
let interceptOpen: ((target: string, run: () => void) => boolean) | null = null;
let releaseOpen: (() => void) | null = null;
let interceptWrite:
	| ((run: () => void, fail: (error: Error) => void) => boolean)
	| null = null;
let releaseWrite: (() => void) | null = null;

vi.mock("node:fs", async () => {
	const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
	const runWrite = (method: "write" | "writev", args: unknown[]) => {
		const resumeWrite = () => Reflect.apply(actual[method], actual, args);
		const failWrite = (error: Error) =>
			(args.at(-1) as (error: Error, written: number) => void)(error, 0);
		if (!interceptWrite?.(resumeWrite, failWrite)) resumeWrite();
	};
	return {
		...actual,
		open: ((...args: unknown[]) => {
			const resumeOpen = () => {
				Reflect.apply(actual.open, actual, args);
			};
			if (!interceptOpen?.(String(args[0]), resumeOpen)) resumeOpen();
		}) as typeof actual.open,
		write: ((...args: unknown[]) =>
			runWrite("write", args)) as typeof actual.write,
		writev: ((...args: unknown[]) =>
			runWrite("writev", args)) as typeof actual.writev,
	};
});

vi.mock("node:fs/promises", async () => {
	const actual =
		await vi.importActual<typeof import("node:fs/promises")>(
			"node:fs/promises",
		);
	return {
		...actual,
		mkdir: vi
			.fn()
			.mockImplementation(
				async (
					target: string,
					options?: Parameters<typeof actual.mkdir>[1],
				) => {
					const delayed = Boolean(
						mkdirDelay && target.includes("delayed-extracted"),
					);
					if (delayed) {
						startDelayedMkdir?.();
						await mkdirDelay;
					}
					const result = await actual.mkdir(target, options);
					if (delayed) finishDelayedMkdir?.();
					return result;
				},
			),
		rm: async (...args: Parameters<typeof actual.rm>) => {
			const result = await actual.rm(...args);
			if (String(args[0]).endsWith(`${path.sep}link.txt`))
				await afterSymlinkRm?.();

			return result;
		},
		link: async (...args: Parameters<typeof actual.link>) => {
			await beforeLink?.();
			try {
				return await actual.link(...args);
			} catch (err) {
				if ((err as NodeJS.ErrnoException).code === "EEXIST")
					await afterLinkExists?.();
				throw err;
			}
		},
	};
});

import * as fs from "node:fs/promises";
import { packTar, unpackTar } from "../../src/fs";
import { packTar as packTarWeb } from "../../src/web";
import { chunkBytes } from "../helpers/bytes";
import { createDeferred } from "../helpers/deferred";
import { writeTree } from "../helpers/tree";

const writeAndReuseChunks = async (
	stream: Writable,
	archive: Uint8Array,
	size: number,
) => {
	for (const chunk of chunkBytes(archive, size)) {
		const written = createDeferred();
		stream.write(chunk, () => written.resolve());
		await written.promise;
		if (stream.destroyed) return;
		chunk.fill(0);
	}
};

// Destroy may close the stream before the in-flight write settles.
const writeUntilCancelled = async (
	stream: Writable,
	archive: Uint8Array,
	reason: Error,
) => {
	const done = finished(stream);
	const written = new Promise<void>((resolve) =>
		stream.write(archive, () => resolve()),
	);
	await expect(done).rejects.toBe(reason);
	await written;
};

describe("extract", () => {
	afterEach(async () => {
		mkdirDelay = null;
		releaseMkdir?.();
		releaseMkdir = null;
		startDelayedMkdir = null;
		afterSymlinkRm = null;
		beforeLink = null;
		afterLinkExists = null;
		releaseOpen?.();
		interceptOpen = null;
		releaseOpen = null;
		interceptWrite = null;
		releaseWrite?.();
		releaseWrite = null;
		finishDelayedMkdir = null;
	});

	it("propagates file write backpressure to the source", async ({ tmpDir }) => {
		const body = new Uint8Array(16 * 1024 * 1024).fill(97);
		const archive = await packTarWeb([
			{
				header: { name: "large.bin", type: "file", size: body.length },
				body,
			},
		]);
		const chunkSize = 64 * 1024;
		const maxBufferedChunks = (8 * 1024 * 1024) / chunkSize;
		let pulledChunks = 0;
		function* chunks() {
			for (const chunk of chunkBytes(archive, chunkSize)) {
				pulledChunks++;
				yield chunk;
			}
		}

		interceptWrite = (resumeWrite) => {
			releaseWrite = resumeWrite;
			return true;
		};
		const destDir = path.join(tmpDir, "backpressured");
		const extraction = pipeline(
			Readable.from(chunks(), { highWaterMark: 1 }),
			unpackTar(destDir),
		);
		await vi.waitFor(() => expect(releaseWrite).toBeTypeOf("function"));
		await vi.waitFor(() =>
			expect(pulledChunks).toBeGreaterThanOrEqual(maxBufferedChunks),
		);
		const pulledBeforeRelease = pulledChunks;
		const release = releaseWrite;
		interceptWrite = null;
		releaseWrite = null;
		release?.();
		await extraction;

		expect(pulledBeforeRelease).toBeLessThanOrEqual(maxBufferedChunks + 2);
		expect((await fs.stat(path.join(destDir, "large.bin"))).size).toBe(
			body.length,
		);
	});

	it("rejects an active asynchronous file write error", async ({ tmpDir }) => {
		const body = new Uint8Array(256 * 1024 + 1).fill(97);
		const archive = await packTarWeb([
			{
				header: { name: "write-error.bin", type: "file", size: body.length },
				body,
			},
		]);
		const pendingWrite: { fail?: (error: Error) => void } = {};
		interceptWrite = (_, fail) => {
			pendingWrite.fail = fail;
			return true;
		};
		const source = new Readable({ read() {} });
		const unpackStream = unpackTar(path.join(tmpDir, "write-error"));
		const extraction = pipeline(source, unpackStream);

		source.push(archive.subarray(0, 513));
		await vi.waitFor(() => expect(unpackStream.writableLength).toBe(0));
		source.push(archive.subarray(513, 512 + body.length));
		await vi.waitFor(() => expect(pendingWrite.fail).toBeTypeOf("function"));

		const writeError = new Error("disk write failed");
		pendingWrite.fail?.(writeError);
		await expect(extraction).rejects.toBe(writeError);
	});

	it("rejects clean cancellation while file writes are backpressured", async ({
		tmpDir,
	}) => {
		const body = new Uint8Array(16 * 1024 * 1024).fill(97);
		const archive = await packTarWeb([
			{
				header: { name: "large.bin", type: "file", size: body.length },
				body,
			},
		]);
		interceptWrite = (resumeWrite) => {
			releaseWrite = resumeWrite;
			return true;
		};
		const destDir = path.join(tmpDir, "cancelled-backpressure");
		const unpackStream = unpackTar(destDir);
		const extraction = pipeline(Readable.from([archive]), unpackStream);
		await vi.waitFor(() => expect(releaseWrite).toBeTypeOf("function"));

		unpackStream.destroy();
		await expect(extraction).rejects.toMatchObject({ name: "AbortError" });

		const release = releaseWrite;
		interceptWrite = null;
		releaseWrite = null;
		release?.();
		await vi.waitFor(async () => {
			expect((await fs.stat(path.join(destDir, "large.bin"))).size).toBe(0);
		});
	});

	it("cancels detached file writes without waiting for their callbacks", async ({
		tmpDir,
	}) => {
		const body = new Uint8Array(256 * 1024).fill(97);
		const archive = await packTarWeb([
			{
				header: { name: "detached.bin", type: "file", size: body.length },
				body,
			},
		]);
		interceptWrite = (resumeWrite) => {
			releaseWrite = resumeWrite;
			return true;
		};
		const destDir = path.join(tmpDir, "cancelled-detached");
		const unpackStream = unpackTar(destDir);
		const extraction = pipeline(Readable.from([archive]), unpackStream);
		await vi.waitFor(() => expect(releaseWrite).toBeTypeOf("function"));

		const cancelError = new Error("cancel detached write");
		unpackStream.destroy(cancelError);
		await expect(extraction).rejects.toBe(cancelError);

		const release = releaseWrite;
		interceptWrite = null;
		releaseWrite = null;
		release?.();
		await vi.waitFor(async () => {
			expect((await fs.stat(path.join(destDir, "detached.bin"))).size).toBe(0);
		});
	});

	it("does not open an entry after path preparation is cancelled", async ({
		tmpDir,
	}) => {
		const archive = await packTarWeb([
			{
				header: { name: "late.txt", type: "file", size: 4 },
				body: "late",
			},
		]);
		const delayedMkdir = createDeferred();
		mkdirDelay = delayedMkdir.promise;
		releaseMkdir = delayedMkdir.resolve;
		const mkdirFinished = createDeferred();
		finishDelayedMkdir = mkdirFinished.resolve;
		const destDir = path.join(tmpDir, "delayed-extracted-cancelled");
		const unpackStream = unpackTar(destDir);
		const extraction = pipeline(Readable.from([archive]), unpackStream);
		await vi.waitFor(() =>
			expect(unpackStream.writableLength).toBeGreaterThan(0),
		);

		const cancelError = new Error("cancel path preparation");
		unpackStream.destroy(cancelError);
		await expect(extraction).rejects.toBe(cancelError);
		releaseMkdir?.();
		await mkdirFinished.promise;
		await new Promise<void>((resolve) => setImmediate(resolve));

		await expect(fs.access(path.join(destDir, "late.txt"))).rejects.toThrow();
		mkdirDelay = null;
		releaseMkdir = null;
	});

	it("allows input buffers to be reused after each write callback", async ({
		tmpDir,
	}) => {
		const archive = await packTarWeb([
			{ header: { name: "file.txt", size: 3 }, body: "abc" },
		]);
		const destDir = path.join(tmpDir, "reuse");
		const stream = unpackTar(destDir, { strict: true });

		const writes = createDeferred();
		interceptWrite = (resume) => {
			void writes.promise.then(resume);
			return true;
		};

		// Split both the header and the body, then reuse each chunk before disk I/O.
		const done = finished(stream);
		await writeAndReuseChunks(stream, archive, 257);
		writes.resolve();
		stream.end();
		await done;

		expect(await fs.readFile(path.join(destDir, "file.txt"), "utf8")).toBe(
			"abc",
		);
	});

	it.for([
		// End exactly at the body boundary, or span padding and the next header.
		[1024, 512],
		[1025, 700],
	])(
		"keeps the next header after reusing a filtered %i-byte body in %i-byte chunks",
		async ([size, chunkSize], { tmpDir }) => {
			const archive = await packTarWeb([
				{ header: { name: "skip", size }, body: new Uint8Array(size) },
				{ header: { name: "keep", size: 3 }, body: "abc" },
			]);
			const stream = unpackTar(tmpDir, {
				strict: true,
				filter(header) {
					if (header.name === "keep") return true;
					// The parser must use the original size, not this callback's value.
					header.size = 4096;
					return false;
				},
			});

			const done = finished(stream);
			await writeAndReuseChunks(stream, archive, chunkSize);
			stream.end();
			await done;
			expect(await fs.readFile(path.join(tmpDir, "keep"), "utf8")).toBe("abc");
		},
	);

	it("flushes a partial file when non-strict input ends mid-entry", async ({
		tmpDir,
	}) => {
		const archive = await packTarWeb([
			{
				header: { name: "partial.txt", type: "file", size: 3 },
				body: "abc",
			},
		]);
		const destDir = path.join(tmpDir, "non-strict-partial");

		await pipeline(
			Readable.from([archive.subarray(0, 515)]),
			unpackTar(destDir, { strict: false }),
		);

		expect(await fs.readFile(path.join(destDir, "partial.txt"), "utf8")).toBe(
			"abc",
		);
	});

	it("strips path components on extract", async ({ tmpDir }) => {
		const sourceDir = await writeTree(path.join(tmpDir, "source"), {
			"a/test.txt": "test\n",
		});
		const destDir = path.join(tmpDir, "extracted");

		const packStream = packTar(sourceDir);
		const unpackStream = unpackTar(destDir, { strip: 1 });

		await pipeline(packStream, unpackStream);

		const files = await fs.readdir(destDir);
		expect(files).toEqual(["test.txt"]);
	});

	it("maps headers on extract", async ({ tmpDir }) => {
		const sourceDir = await writeTree(path.join(tmpDir, "source"), {
			"hello.txt": "hello world\n",
		});
		const destDir = path.join(tmpDir, "extracted");

		const packStream = packTar(sourceDir);
		const unpackStream = unpackTar(destDir, {
			map: (header) => {
				header.name = `prefixed/${header.name}`;
				return header;
			},
		});

		await pipeline(packStream, unpackStream);

		const files = await fs.readdir(path.join(destDir, "prefixed"));
		expect(files).toEqual(["hello.txt"]);
	});

	it.for([false, true])(
		"stops extraction when a filter cancels and returns %s",
		async (keep, { tmpDir }) => {
			const archive = await packTarWeb([
				{ header: { name: "a", size: 0 } },
				{ header: { name: "later/", size: 0, type: "directory" } },
			]);
			const reason = new Error("cancelled");
			const seen: string[] = [];
			const stream = unpackTar(tmpDir, {
				filter(header) {
					seen.push(header.name);
					if (header.name !== "a") return true;
					stream.destroy(reason);
					return keep;
				},
				map(header) {
					seen.push("map");
					return header;
				},
			});

			const done = finished(stream);
			stream.end(archive);
			await expect(done).rejects.toBe(reason);
			expect(seen).toEqual(["a"]);
			expect(await fs.readdir(tmpDir)).toEqual([]);
		},
	);

	it.for(["during", "after"])(
		"cancels %s mapping before preparing a directory",
		async (when, { tmpDir }) => {
			const archive = await packTarWeb([
				{ header: { name: "later/", size: 0, type: "directory" } },
			]);
			const reason = new Error("cancelled");
			const stream = unpackTar(tmpDir, {
				map(header) {
					if (when === "during") stream.destroy(reason);
					else queueMicrotask(() => stream.destroy(reason));
					return header;
				},
			});

			await writeUntilCancelled(stream, archive, reason);
			expect(await fs.readdir(tmpDir)).toEqual([]);
		},
	);

	it("does not retry destination creation after a clean destroy", async ({
		tmpDir,
	}) => {
		const mkdir = vi.mocked(fs.mkdir);
		mkdir
			.mockClear()
			.mockRejectedValueOnce(
				Object.assign(new Error("missing"), { code: "ENOENT" }),
			);
		unpackTar(tmpDir).destroy();
		await nextTurn();
		expect(mkdir).toHaveBeenCalledTimes(1);
	});

	it("does not create child directories after cancellation during mkdir", async ({
		tmpDir,
	}) => {
		const archive = await packTarWeb([
			{ header: { name: "parent/child/", size: 0, type: "directory" } },
		]);
		const reason = new Error("cancelled");
		const stream = unpackTar(tmpDir);
		vi.mocked(fs.mkdir).mockImplementationOnce(async (dir) => {
			await originalFs.mkdir(dir);
			stream.destroy(reason);
		});

		const lstat = vi.spyOn(fs, "lstat");
		const lutimes = vi.spyOn(fs, "lutimes");
		try {
			await writeUntilCancelled(stream, archive, reason);
			expect(lstat).not.toHaveBeenCalledWith(
				path.join(tmpDir, "parent", "child"),
			);
			expect(lutimes).not.toHaveBeenCalled();
			expect(await fs.readdir(path.join(tmpDir, "parent"))).toEqual([]);
		} finally {
			lstat.mockRestore();
			lutimes.mockRestore();
		}
	});

	it.for(["before", "after"])(
		"stops symlink replacement when cancelled %s removing the old file",
		async (when, { tmpDir }) => {
			const file = path.join(tmpDir, "link.txt");
			await fs.writeFile(file, "original");
			const archive = await packTarWeb([
				{
					header: {
						name: "link.txt",
						size: 0,
						type: "symlink",
						linkname: "target",
					},
				},
			]);
			const reason = new Error("cancelled");
			const stream = unpackTar(tmpDir);
			const link = vi.spyOn(fs, "symlink").mockImplementationOnce(async () => {
				if (when === "before") stream.destroy(reason);
				throw Object.assign(new Error("exists"), { code: "EEXIST" });
			});
			afterSymlinkRm = async () => {
				stream.destroy(reason);
			};

			try {
				await writeUntilCancelled(stream, archive, reason);
				expect(link).toHaveBeenCalledTimes(1);
				if (when === "before")
					expect(await fs.readFile(file, "utf8")).toBe("original");
				else expect(await fs.readdir(tmpDir)).toEqual([]);
			} finally {
				link.mockRestore();
			}
		},
	);

	it.skipIf(process.platform === "win32")(
		"checks a created symlink even if its first identity lookup fails",
		async ({ tmpDir }) => {
			const archive = await packTarWeb([
				{
					header: { name: "loop", type: "symlink", size: 0, linkname: "loop" },
				},
			]);
			const failure = new Error("stat failed");
			const lstat = vi.spyOn(fs, "lstat").mockRejectedValueOnce(failure);
			try {
				await expect(
					pipeline(Readable.from([archive]), unpackTar(tmpDir)),
				).rejects.toBe(failure);
				expect(await fs.readdir(tmpDir)).toEqual([]);
			} finally {
				lstat.mockRestore();
			}
		},
	);

	it.skipIf(process.platform === "win32")(
		"checks a symlink created while extraction is being cancelled",
		async ({ tmpDir }) => {
			const archive = await packTarWeb([
				{
					header: { name: "loop", type: "symlink", size: 0, linkname: "loop" },
				},
			]);
			const reason = new Error("cancelled");
			const stream = unpackTar(tmpDir);
			const link = vi
				.spyOn(fs, "symlink")
				.mockImplementationOnce(async (...args) => {
					stream.destroy(reason);
					await originalFs.symlink(...args);
				});
			try {
				await writeUntilCancelled(stream, archive, reason);
				expect(await fs.readdir(tmpDir)).toEqual([]);
			} finally {
				link.mockRestore();
			}
		},
	);

	it.skipIf(process.platform === "win32")(
		"removes an invalid symlink even when cancelled during final validation",
		async ({ tmpDir }) => {
			const archive = await packTarWeb([
				{
					header: {
						name: "link.txt",
						size: 0,
						type: "symlink",
						linkname: "link.txt",
					},
				},
			]);
			const reason = new Error("cancelled");
			const stream = unpackTar(tmpDir);
			const realpath = vi
				.spyOn(fs, "realpath")
				.mockImplementation(async (file) => {
					if (path.basename(String(file)) === "link.txt")
						stream.destroy(reason);
					return originalFs.realpath(file);
				});
			try {
				const done = finished(stream);
				const ended = new Promise((resolve) =>
					stream.end(archive, (err?: Error) => resolve(err)),
				);
				await expect(done).rejects.toBe(reason);
				expect(await ended).toBe(reason);
				expect(await fs.readdir(tmpDir)).toEqual([]);
			} finally {
				realpath.mockRestore();
			}
		},
	);

	it("filters entries on extract", async ({ tmpDir }) => {
		const sourceDir = await writeTree(path.join(tmpDir, "source"), {
			".gitignore": "link\n",
		});
		const destDir = path.join(tmpDir, "extracted");

		const packStream = packTar(sourceDir);
		const unpackStream = unpackTar(destDir, {
			filter: (header) => header.name !== ".gitignore",
		});

		await pipeline(packStream, unpackStream);

		const files = await fs.readdir(destDir);
		expect(files.includes(".gitignore")).toBe(false);
	});

	it("preserves Unicode spelling in the destination and entry name", async ({
		tmpDir,
	}) => {
		const destDir = path.join(tmpDir, "Masaüstü", "project");
		const decomposedDest = destDir.normalize("NFD");
		const fileName = "café.txt";
		await fs.mkdir(destDir, { recursive: true });

		let aliasesDecomposedPath = false;
		try {
			const [destStat, decomposedStat] = await Promise.all([
				fs.lstat(destDir),
				fs.lstat(decomposedDest),
			]);
			aliasesDecomposedPath = destStat.ino === decomposedStat.ino;
		} catch {
			// Byte-preserving filesystems do not expose the decomposed spelling yet.
		}

		const tarBuffer = await packTarWeb([
			{
				header: { name: fileName, size: 5, type: "file" },
				body: "hello",
			},
		]);
		await pipeline(Readable.from([tarBuffer]), unpackTar(destDir));

		expect(await fs.readFile(path.join(destDir, fileName), "utf8")).toBe(
			"hello",
		);
		expect(await fs.readdir(destDir)).toEqual([fileName]);
		if (!aliasesDecomposedPath && decomposedDest !== destDir)
			await expect(fs.lstat(decomposedDest)).rejects.toThrow();
	});

	it("waits for destination directory creation when all entries are filtered", async ({
		tmpDir,
	}) => {
		const destDir = path.join(tmpDir, "delayed-extracted");

		// Set up the delay for mkdir
		const delayedMkdir = createDeferred();
		const delayedMkdirStarted = createDeferred();
		mkdirDelay = delayedMkdir.promise;
		releaseMkdir = delayedMkdir.resolve;
		startDelayedMkdir = delayedMkdirStarted.resolve;

		try {
			const entries = [
				{
					header: {
						name: "ignored.txt",
						size: 0,
						type: "file" as const,
					},
				},
			];

			const tarBuffer = await packTarWeb(entries);
			const packStream = Readable.from([tarBuffer]);
			const unpackStream = unpackTar(destDir, { filter: () => false });

			let settled = false;
			const pipelinePromise = pipeline(packStream, unpackStream);
			void pipelinePromise.then(
				() => {
					settled = true;
				},
				() => {
					settled = true;
				},
			);

			await delayedMkdirStarted.promise;
			await Promise.resolve();
			expect(settled).toBe(false);

			// Release the mkdir and let the pipeline complete
			releaseMkdir?.();
			await pipelinePromise;

			// Verify the destination directory was created and no files were extracted
			await expect(originalFs.readdir(destDir)).resolves.toEqual([]);
		} finally {
			mkdirDelay = null;
			releaseMkdir = null;
		}
	});

	it("extracts files with correct permissions", async ({ tmpDir }) => {
		const sourceDir = await writeTree(path.join(tmpDir, "source"), {
			"hello.txt": "hello world\n",
		});
		const destDir = path.join(tmpDir, "extracted");

		const packStream = packTar(sourceDir);
		const unpackStream = unpackTar(destDir);

		await pipeline(packStream, unpackStream);

		const originalStat = await fs.stat(path.join(sourceDir, "hello.txt"));
		const extractedStat = await fs.stat(path.join(destDir, "hello.txt"));

		expect(extractedStat.mode).toBe(originalStat.mode);
	});

	it("handles directory mode override", async ({ tmpDir }) => {
		const destDir = path.join(tmpDir, "extracted");

		const entries = [
			{
				header: {
					name: "testdir",
					size: 0,
					type: "directory" as const,
					mode: 0o700,
				},
			},
		];

		const tarBuffer = await packTarWeb(entries);
		const unpackStream = unpackTar(destDir, {
			dmode: 0o755, // Override directory mode
		});

		await pipeline(Readable.from([tarBuffer]), unpackStream);

		const dirPath = path.join(destDir, "testdir");
		const stats = await fs.stat(dirPath);

		// Check that directory mode override was applied
		if (process.platform === "win32") {
			// On Windows, file permissions work differently - just check it's a directory
			expect(stats.isDirectory()).toBe(true);
		} else {
			expect(stats.mode & 0o777).toBe(0o755);
		}
	});

	it("handles symlink validation with cache invalidation", async ({
		tmpDir,
	}) => {
		const destDir = path.join(tmpDir, "extracted");

		// First create a directory, then replace it with a symlink
		const entries = [
			{
				header: {
					name: "testdir",
					size: 0,
					type: "directory" as const,
					mode: 0o755,
				},
			},
			{
				header: {
					name: "testsymlink",
					size: 0,
					type: "symlink" as const,
					linkname: "testdir", // Safe symlink within extraction directory
				},
			},
		];

		const tarBuffer = await packTarWeb(entries);
		const unpackStream = unpackTar(destDir);

		// This should handle cache invalidation properly
		await pipeline(Readable.from([tarBuffer]), unpackStream);

		// Verify both directory and symlink were created
		const dirStats = await fs.lstat(path.join(destDir, "testdir"));
		expect(dirStats.isDirectory()).toBe(true);

		const linkStats = await fs.lstat(path.join(destDir, "testsymlink"));
		expect(linkStats.isSymbolicLink()).toBe(true);

		const linkTarget = await fs.readlink(path.join(destDir, "testsymlink"));
		expect(linkTarget).toBe("testdir");
	});

	it.skipIf(process.platform === "win32")(
		"rejects symlink parent swaps without writing outside",
		async ({ tmpDir }) => {
			const destDir = path.join(tmpDir, "extracted");
			const parentDir = path.join(destDir, "dir");
			const outsideDir = path.join(tmpDir, "outside");
			await fs.mkdir(parentDir, { recursive: true });
			await fs.mkdir(outsideDir);
			await fs.writeFile(path.join(parentDir, "link.txt"), "existing");

			afterSymlinkRm = async () => {
				afterSymlinkRm = null;
				await originalFs.rm(parentDir, { recursive: true });
				await originalFs.symlink(outsideDir, parentDir);
			};

			const tarBuffer = await packTarWeb([
				{
					header: {
						name: "dir/link.txt",
						size: 0,
						type: "symlink",
						linkname: "../target.txt",
					},
				},
			]);

			await expect(
				pipeline(Readable.from([tarBuffer]), unpackTar(destDir)),
			).rejects.toThrow("Symlink parent changed");
			expect(await originalFs.readdir(outsideDir)).toEqual([]);
		},
	);

	it.skipIf(process.platform === "win32")(
		"keeps same-chunk parent replacement from redirecting pending file opens",
		async ({ tmpDir }) => {
			const destDir = path.join(tmpDir, "extracted");
			const safeDir = path.join(destDir, "safe");
			const outsideDir = path.join(tmpDir, "outside");
			await fs.mkdir(safeDir, { recursive: true });
			await fs.mkdir(outsideDir, { recursive: true });
			await fs.symlink("safe", path.join(destDir, "cached"));
			await fs.symlink("../outside", path.join(destDir, "redirect"));

			const expectedOpenPath = path.join(
				await originalFs.realpath(safeDir),
				"inside.txt",
			);
			const openStarted = createDeferred<string>();
			interceptOpen = (target, resumeOpen) => {
				if (path.basename(target) !== "inside.txt") return false;
				interceptOpen = null;
				releaseOpen = resumeOpen;
				openStarted.resolve(target);
				return true;
			};

			const tarBuffer = await packTarWeb([
				{
					header: {
						name: "cached/inside.txt",
						size: 5,
						type: "file",
					},
					body: "hello",
				},
				{
					header: {
						name: "cached",
						size: 0,
						type: "symlink",
						linkname: "redirect",
					},
				},
			]);
			const pipelinePromise = expect(
				pipeline(
					Readable.from([tarBuffer]),
					unpackTar(destDir, { concurrency: 2 }),
				),
			).rejects.toThrow("points outside the extraction directory");

			expect(await openStarted.promise).toBe(expectedOpenPath);
			await vi.waitFor(async () => {
				expect(await originalFs.readlink(path.join(destDir, "cached"))).toBe(
					"redirect",
				);
			});
			if (!releaseOpen) throw new Error("Open was not delayed");
			const release = releaseOpen;
			releaseOpen = null;
			release();

			await pipelinePromise;
			expect(
				await originalFs.readFile(path.join(safeDir, "inside.txt"), "utf8"),
			).toBe("hello");
			expect(await originalFs.readdir(outsideDir)).toEqual([]);
		},
	);

	it("handles file permissions and timestamps correctly", async ({
		tmpDir,
	}) => {
		const destDir = path.join(tmpDir, "extracted");
		const testTime = new Date("2020-01-01T12:00:00Z");

		const entries = [
			{
				header: {
					name: "test-file.txt",
					size: 12,
					type: "file" as const,
					mode: 0o600, // Specific permissions
					mtime: testTime,
				},
				body: "hello world\n",
			},
		];

		const tarBuffer = await packTarWeb(entries);
		const unpackStream = unpackTar(destDir, {
			fmode: 0o644, // Override file mode
		});

		await pipeline(Readable.from([tarBuffer]), unpackStream);

		const filePath = path.join(destDir, "test-file.txt");
		const stats = await fs.stat(filePath);

		// Check that file mode override was applied
		if (process.platform === "win32") {
			// On Windows, file permissions work differently - just check it's a file
			expect(stats.isFile()).toBe(true);
		} else {
			expect(stats.mode & 0o777).toBe(0o644);
		}

		const content = await fs.readFile(filePath, "utf8");
		expect(content).toBe("hello world\n");
	});

	it("handles maxDepth validation", async ({ tmpDir }) => {
		const destDir = path.join(tmpDir, "extracted");

		const entries = [
			{
				header: {
					name: "a/very/deep/nested/path/that/exceeds/max/depth.txt",
					size: 12,
					type: "file" as const,
					mode: 0o644,
				},
				body: "hello world\n",
			},
		];

		const tarBuffer = await packTarWeb(entries);
		const unpackStream = unpackTar(destDir, { maxDepth: 3 });

		await expect(
			pipeline(Readable.from([tarBuffer]), unpackStream),
		).rejects.toThrow("Tar exceeds max specified depth.");
	});

	it("strips absolute paths in entries", async ({ tmpDir }) => {
		const destDir = path.join(tmpDir, "extracted");

		const entries = [
			{
				header: {
					name: "/absolute/path.txt",
					size: 12,
					type: "file" as const,
					mode: 0o644,
				},
				body: "hello world\n",
			},
		];

		const tarBuffer = await packTarWeb(entries);
		const unpackStream = unpackTar(destDir);

		// Should succeed by stripping the absolute path prefix
		await expect(
			pipeline(Readable.from([tarBuffer]), unpackStream),
		).resolves.toBeUndefined();

		// File should be extracted with stripped path: absolute/path.txt
		const filePath = path.join(destDir, "absolute", "path.txt");
		const fileContent = await fs.readFile(filePath, "utf8");
		expect(fileContent).toBe("hello world\n");
	});

	it("handles hardlink with absolute target", async ({ tmpDir }) => {
		const destDir = path.join(tmpDir, "extracted");

		const entries = [
			{
				header: {
					name: "hardlink",
					size: 0,
					type: "link" as const,
					linkname: "/absolute/target",
				},
			},
		];

		const tarBuffer = await packTarWeb(entries);
		const unpackStream = unpackTar(destDir);

		await expect(
			pipeline(Readable.from([tarBuffer]), unpackStream),
		).rejects.toThrow(
			'Hardlink "/absolute/target" points outside the extraction directory.',
		);
	});

	it.skipIf(process.platform === "win32")(
		"finishes verifying an in-flight hardlink but skips the next one on cancellation",
		async ({ tmpDir }) => {
			await fs.writeFile(path.join(tmpDir, "target"), "data");
			const archive = await packTarWeb(
				["first", "second"].map((name) => ({
					header: { name, type: "link" as const, size: 0, linkname: "target" },
				})),
			);
			const reason = new Error("cancelled");
			const stream = unpackTar(tmpDir);
			const entered = createDeferred();
			const release = createDeferred();
			beforeLink = async () => {
				stream.destroy(reason);
				entered.resolve();
				await release.promise;
			};

			const done = finished(stream).catch((error) => error);
			stream.end(archive);
			await entered.promise;
			try {
				await nextTurn();
				expect(stream.closed).toBe(false);
			} finally {
				release.resolve();
			}
			expect(await done).toBe(reason);
			expect((await fs.readdir(tmpDir)).sort()).toEqual(["first", "target"]);
		},
	);

	it.skipIf(process.platform === "win32")(
		"does not replace an existing hardlink output through a redirected parent",
		async ({ tmpDir }) => {
			const dest = path.join(tmpDir, "extract");
			const parent = path.join(dest, "dir");
			const other = path.join(tmpDir, "other");
			await fs.mkdir(parent, { recursive: true });
			await fs.mkdir(other);
			await fs.writeFile(path.join(dest, "target"), "data");
			await fs.writeFile(path.join(parent, "output"), "original");
			await fs.writeFile(path.join(other, "output"), "untouched");
			afterLinkExists = async () => {
				await originalFs.rename(parent, path.join(dest, "moved"));
				await originalFs.symlink(other, parent);
			};

			const archive = await packTarWeb([
				{
					header: {
						name: "dir/output",
						type: "link",
						size: 0,
						linkname: "target",
					},
				},
			]);
			await expect(
				pipeline(Readable.from([archive]), unpackTar(dest)),
			).rejects.toThrow(/parent changed/);
			expect(await fs.readFile(path.join(other, "output"), "utf8")).toBe(
				"untouched",
			);
		},
	);

	it.skipIf(process.platform === "win32")(
		"keeps a replacement file when hardlink verification fails",
		async ({ tmpDir }) => {
			await fs.writeFile(path.join(tmpDir, "target"), "data");
			const output = path.join(tmpDir, "output");
			const archive = await packTarWeb([
				{
					header: { name: "output", type: "link", size: 0, linkname: "target" },
				},
			]);
			const link = vi
				.spyOn(fs, "link")
				.mockImplementationOnce(async (src, dest) => {
					await originalFs.link(src, dest);
					await originalFs.unlink(dest);
					await originalFs.writeFile(dest, "replacement");
				});
			try {
				await expect(
					pipeline(Readable.from([archive]), unpackTar(tmpDir)),
				).rejects.toThrow("changed during creation");
				expect(await fs.readFile(output, "utf8")).toBe("replacement");
			} finally {
				link.mockRestore();
			}
		},
	);

	it
		.skipIf(process.platform === "win32")
		.for(["existing", "changed", "cleanup failure"])(
		"checks hardlink identity and preserves validation errors: %s",
		async (when, { tmpDir }) => {
			const target = path.join(tmpDir, "target");
			const output = path.join(tmpDir, "output");
			const other = path.join(tmpDir, "other");
			await fs.writeFile(target, "target");
			await fs.writeFile(other, "other");
			if (when === "existing") await fs.link(other, output);
			else beforeLink = () => originalFs.rename(other, target);

			const unlink =
				when === "cleanup failure"
					? vi
							.spyOn(fs, "unlink")
							.mockRejectedValueOnce(new Error("cleanup failed"))
					: undefined;
			const original = await originalFs.lstat(target, { bigint: true });
			const lstat = vi
				.spyOn(fs, "lstat")
				.mockImplementation(async (file, opts) => {
					const stat = await originalFs.lstat(file, { bigint: true });
					const ino = 2n ** 53n + (stat.ino === original.ino ? 0n : 1n);
					return Object.assign(stat, { ino: opts?.bigint ? ino : Number(ino) });
				});
			try {
				const archive = await packTarWeb([
					{
						header: {
							name: "output",
							size: 0,
							type: "link",
							linkname: "target",
						},
					},
				]);
				const result = pipeline(Readable.from([archive]), unpackTar(tmpDir));
				if (when === "existing") {
					await result;
					expect(await fs.readFile(output, "utf8")).toBe("target");
				} else {
					await expect(result).rejects.toThrow("changed during creation");
					if (when === "changed")
						await expect(originalFs.lstat(output)).rejects.toMatchObject({
							code: "ENOENT",
						});
					else expect(unlink).toHaveBeenCalledOnce();
				}
			} finally {
				unlink?.mockRestore();
				lstat.mockRestore();
			}
		},
	);

	it.skipIf(process.platform === "win32")(
		"retries when an existing hardlink output disappears",
		async ({ tmpDir }) => {
			const targetPath = path.join(tmpDir, "target.txt");
			const outPath = path.join(tmpDir, "link.txt");
			await fs.writeFile(targetPath, "target");
			await fs.writeFile(outPath, "existing");

			let collisions = 0;
			afterLinkExists = async () => {
				collisions++;
				await originalFs.rm(outPath, { force: true });
			};

			const tarBuffer = await packTarWeb([
				{
					header: {
						name: "link.txt",
						size: 0,
						type: "link",
						linkname: "target.txt",
					},
				},
			]);

			await pipeline(Readable.from([tarBuffer]), unpackTar(tmpDir));

			expect(collisions).toBe(1);
			const targetStat = await fs.stat(targetPath);
			const linkStat = await fs.stat(outPath);
			expect(linkStat.ino).toBe(targetStat.ino);
		},
	);

	it.skipIf(process.platform === "win32")(
		"keeps an existing hardlink when its target path disappears",
		async ({ tmpDir }) => {
			const targetPath = path.join(tmpDir, "target.txt");
			const outPath = path.join(tmpDir, "link.txt");
			await fs.writeFile(targetPath, "target");
			await fs.link(targetPath, outPath);

			beforeLink = () => originalFs.rm(targetPath, { force: true });

			const tarBuffer = await packTarWeb([
				{
					header: {
						name: "link.txt",
						size: 0,
						type: "link",
						linkname: "target.txt",
					},
				},
			]);

			await pipeline(Readable.from([tarBuffer]), unpackTar(tmpDir));

			await expect(fs.access(targetPath)).rejects.toThrow();
			expect(await fs.readFile(outPath, "utf8")).toBe("target");
		},
	);

	it("handles timestamps on symlinks", async ({ tmpDir }) => {
		const destDir = path.join(tmpDir, "extracted");
		const testTime = new Date("2020-01-01T00:00:00Z");

		const entries = [
			{
				header: {
					name: "test-symlink",
					size: 0,
					type: "symlink" as const,
					linkname: "target",
					mtime: testTime,
				},
			},
		];

		const tarBuffer = await packTarWeb(entries);
		const unpackStream = unpackTar(destDir);

		await pipeline(Readable.from([tarBuffer]), unpackStream);

		// Verify the symlink was created (timestamp setting is best-effort)
		const linkPath = path.join(destDir, "test-symlink");
		const linkTarget = await fs.readlink(linkPath);
		expect(linkTarget).toBe("target");
	});

	it("handles multiple files with different mtimes", async ({ tmpDir }) => {
		const destDir = path.join(tmpDir, "extracted");
		const mtime1 = new Date("2023-01-01T00:00:00Z");
		const mtime2 = new Date("2023-06-15T12:00:00Z");
		const mtime3 = new Date("2023-12-31T23:59:59Z");

		const entries = [
			{
				header: {
					name: "file1.txt",
					size: 6,
					type: "file" as const,
					mode: 0o644,
					mtime: mtime1,
				},
				body: "file 1",
			},
			{
				header: {
					name: "file2.txt",
					size: 6,
					type: "file" as const,
					mode: 0o644,
					mtime: mtime2,
				},
				body: "file 2",
			},
			{
				header: {
					name: "file3.txt",
					size: 6,
					type: "file" as const,
					mode: 0o644,
					mtime: mtime3,
				},
				body: "file 3",
			},
		];

		const tarBuffer = await packTarWeb(entries);
		const unpackStream = unpackTar(destDir);
		await pipeline(Readable.from([tarBuffer]), unpackStream);

		// Verify each file has correct mtime
		const file1Stats = await fs.stat(path.join(destDir, "file1.txt"));
		const file2Stats = await fs.stat(path.join(destDir, "file2.txt"));
		const file3Stats = await fs.stat(path.join(destDir, "file3.txt"));

		expect(file1Stats.mtime.getTime()).toBe(mtime1.getTime());
		expect(file2Stats.mtime.getTime()).toBe(mtime2.getTime());
		expect(file3Stats.mtime.getTime()).toBe(mtime3.getTime());
	});

	it("handles empty files with mtime", async ({ tmpDir }) => {
		const destDir = path.join(tmpDir, "extracted");
		const testMtime = new Date("2023-07-20T10:15:30Z");

		const entries = [
			{
				header: {
					name: "empty-file.txt",
					size: 0,
					type: "file" as const,
					mode: 0o644,
					mtime: testMtime,
				},
				body: "",
			},
		];

		const tarBuffer = await packTarWeb(entries);
		const unpackStream = unpackTar(destDir);
		await pipeline(Readable.from([tarBuffer]), unpackStream);

		// Verify empty file has correct mtime
		const extractedPath = path.join(destDir, "empty-file.txt");
		const stats = await fs.stat(extractedPath);
		expect(stats.mtime.getTime()).toBe(testMtime.getTime());
		expect(stats.size).toBe(0);
	});

	it("handles files with very old and very new timestamps", async ({
		tmpDir,
	}) => {
		const destDir = path.join(tmpDir, "extracted");
		const oldMtime = new Date("1990-01-01T00:00:00Z");
		const newMtime = new Date("2030-12-31T23:59:59Z");

		const entries = [
			{
				header: {
					name: "old-file.txt",
					size: 8,
					type: "file" as const,
					mode: 0o644,
					mtime: oldMtime,
				},
				body: "old file",
			},
			{
				header: {
					name: "new-file.txt",
					size: 8,
					type: "file" as const,
					mode: 0o644,
					mtime: newMtime,
				},
				body: "new file",
			},
		];

		const tarBuffer = await packTarWeb(entries);
		const unpackStream = unpackTar(destDir);
		await pipeline(Readable.from([tarBuffer]), unpackStream);

		// Verify timestamps
		const oldStats = await fs.stat(path.join(destDir, "old-file.txt"));
		const newStats = await fs.stat(path.join(destDir, "new-file.txt"));

		expect(oldStats.mtime.getTime()).toBe(oldMtime.getTime());
		expect(newStats.mtime.getTime()).toBe(newMtime.getTime());
	});

	it("handles nested directories with file mtimes", async ({ tmpDir }) => {
		const destDir = path.join(tmpDir, "extracted");
		const dirMtime = new Date("2023-05-01T12:00:00Z");
		const fileMtime = new Date("2023-05-02T14:30:00Z");

		const entries = [
			{
				header: {
					name: "nested/",
					size: 0,
					type: "directory" as const,
					mode: 0o755,
					mtime: dirMtime,
				},
			},
			{
				header: {
					name: "nested/deep-file.txt",
					size: 9,
					type: "file" as const,
					mode: 0o644,
					mtime: fileMtime,
				},
				body: "deep file",
			},
		];

		const tarBuffer = await packTarWeb(entries);
		const unpackStream = unpackTar(destDir);
		await pipeline(Readable.from([tarBuffer]), unpackStream);

		// Verify nested file has correct mtime
		const fileStats = await fs.stat(
			path.join(destDir, "nested", "deep-file.txt"),
		);
		expect(fileStats.mtime.getTime()).toBe(fileMtime.getTime());

		// Verify content
		const content = await fs.readFile(
			path.join(destDir, "nested", "deep-file.txt"),
			"utf8",
		);
		expect(content).toBe("deep file");
	});

	it("safely skips unsupported file types", async ({ tmpDir }) => {
		const destDir = path.join(tmpDir, "extracted");

		const entries = [
			{
				header: {
					name: "normal-file.txt",
					size: 12,
					type: "file" as const,
				},
				body: "hello world\n",
			},
			{
				header: {
					name: "char-device",
					size: 0,
					type: "character-device" as const,
				},
			},
			{
				header: {
					name: "block-device",
					size: 0,
					type: "block-device" as const,
				},
			},
			{
				header: {
					name: "fifo-pipe",
					size: 0,
					type: "fifo" as const,
				},
			},
		];

		const tarBuffer = await packTarWeb(entries);

		const unpackStream = unpackTar(destDir);
		await pipeline(Readable.from([tarBuffer]), unpackStream);

		// Check that only the normal file was extracted
		const files = await fs.readdir(destDir);
		expect(files).toEqual(["normal-file.txt"]);

		// Verify the normal file was extracted correctly
		const content = await fs.readFile(
			path.join(destDir, "normal-file.txt"),
			"utf8",
		);
		expect(content).toBe("hello world\n");
	});

	it("handles errors during processing", async ({ tmpDir }) => {
		const destDir = path.join(tmpDir, "extracted");

		// Create a tar with an invalid symlink that will cause an error
		const entries = [
			{
				header: {
					name: "bad-symlink",
					size: 0,
					type: "symlink" as const,
					linkname: "../../../escape-attempt",
				},
			},
		];

		const tarBuffer = await packTarWeb(entries);
		const unpackStream = unpackTar(destDir);

		// This should trigger the processingPromise.catch block due to path validation
		await expect(
			pipeline(Readable.from([tarBuffer]), unpackStream),
		).rejects.toThrow(
			'Symlink "../../../escape-attempt" points outside the extraction directory.',
		);
	});

	describe("edge cases", () => {
		it("handles validate path with non-directory/non-symlink file blocking path", async ({
			tmpDir,
		}) => {
			const destDir = path.join(tmpDir, "extracted");
			await fs.mkdir(destDir, { recursive: true });

			// Create a regular file where we need a directory
			const blockingFile = path.join(destDir, "blocking");
			await fs.writeFile(blockingFile, "content");

			const entries = [
				{
					header: {
						name: "blocking/file.txt",
						size: 12,
						type: "file" as const,
						mode: 0o644,
					},
					body: "hello world\n",
				},
			];

			const tarBuffer = await packTarWeb(entries);
			const unpackStream = unpackTar(destDir);

			await expect(
				pipeline(Readable.from([tarBuffer]), unpackStream),
			).rejects.toThrow("is not a valid directory component");
		});
	});

	describe("malformed archive handling", () => {
		it("should correctly unpack a file entry with erroneous trailing slashes", async ({
			tmpDir,
		}) => {
			const destDir = path.join(tmpDir, "extracted");

			// Arrange: Create an archive where a file entry's path incorrectly ends with a slash.
			const entries = [
				{
					header: {
						name: "my-file.txt/", // Malformed path for a file
						type: "file" as const,
						size: 7,
						mode: 0o644,
						mtime: new Date(),
					},
					body: "content",
				},
			];

			const tarBuffer = await packTarWeb(entries);
			const tarStream = Readable.from([tarBuffer]);
			const unpackStream = unpackTar(destDir);

			await pipeline(tarStream, unpackStream);

			const createdPath = path.join(destDir, "my-file.txt");

			const stats = await fs.stat(createdPath);
			expect(stats.isDirectory()).toBe(true);
			expect(stats.isFile()).toBe(false);
		});

		it("should handle multiple trailing slashes on files", async ({
			tmpDir,
		}) => {
			const destDir = path.join(tmpDir, "extracted");

			const entries = [
				{
					header: {
						name: "document.pdf///", // Multiple trailing slashes
						type: "file" as const,
						size: 12,
						mode: 0o644,
					},
					body: "PDF content\n",
				},
			];

			const tarBuffer = await packTarWeb(entries);
			const unpackStream = unpackTar(destDir);

			await pipeline(Readable.from([tarBuffer]), unpackStream);

			// Should create directory without trailing slashes
			const filePath = path.join(destDir, "document.pdf");
			const stats = await fs.stat(filePath);
			expect(stats.isDirectory()).toBe(true);
		});

		it("should handle trailing slashes on directories (which is valid)", async ({
			tmpDir,
		}) => {
			const destDir = path.join(tmpDir, "extracted");

			const entries = [
				{
					header: {
						name: "valid-dir/", // This is actually valid for directories
						type: "directory" as const,
						size: 0,
						mode: 0o755,
					},
				},
			];

			const tarBuffer = await packTarWeb(entries);
			const unpackStream = unpackTar(destDir);

			await pipeline(Readable.from([tarBuffer]), unpackStream);

			// Should create directory without trailing slash
			const dirPath = path.join(destDir, "valid-dir");
			const stats = await fs.stat(dirPath);
			expect(stats.isDirectory()).toBe(true);
		});

		it("should handle nested paths with trailing slashes", async ({
			tmpDir,
		}) => {
			const destDir = path.join(tmpDir, "extracted");

			const content = "nested\n";
			const entries = [
				{
					header: {
						name: "nested/path/file.txt/", // Nested file with trailing slash
						type: "file" as const,
						size: content.length, // Match actual content size
						mode: 0o644,
					},
					body: content,
				},
			];

			const tarBuffer = await packTarWeb(entries);
			const unpackStream = unpackTar(destDir);

			await pipeline(Readable.from([tarBuffer]), unpackStream);

			// Should create the nested directory structure correctly
			const filePath = path.join(destDir, "nested", "path", "file.txt");
			const stats = await fs.stat(filePath);
			expect(stats.isDirectory()).toBe(true);
		});

		it("converts to directory when PAX header overrides name with trailing slash", async ({
			tmpDir,
		}) => {
			const destDir = path.join(tmpDir, "pax-override");
			await fs.mkdir(destDir, { recursive: true });

			const entries = [
				{
					header: {
						name: "original-name", // No slash in standard header
						type: "file" as const,
						size: 0,
						pax: {
							path: "overridden-name/", // Slash in PAX override
						},
					},
				},
			];

			const tarBuffer = await packTarWeb(entries);
			const unpackStream = unpackTar(destDir);
			await pipeline(Readable.from([tarBuffer]), unpackStream);

			const createdPath = path.join(destDir, "overridden-name");
			const stats = await fs.stat(createdPath);
			expect(stats.isDirectory()).toBe(true);
		});

		it("does NOT convert symlinks to directories even with trailing slash", async ({
			tmpDir,
		}) => {
			const destDir = path.join(tmpDir, "symlink-slash");
			await fs.mkdir(destDir, { recursive: true });

			// Create a target for the symlink
			await fs.writeFile(path.join(destDir, "target"), "target content");

			const entries = [
				{
					header: {
						name: "mylink/", // Trailing slash
						type: "symlink" as const, // But type is SYMLINK
						linkname: "target",
						size: 0,
					},
				},
			];

			const tarBuffer = await packTarWeb(entries);
			const unpackStream = unpackTar(destDir);
			await pipeline(Readable.from([tarBuffer]), unpackStream);

			const createdPath = path.join(destDir, "mylink");
			const stats = await fs.lstat(createdPath);

			expect(stats.isSymbolicLink()).toBe(true);
			expect(stats.isDirectory()).toBe(false);
		});

		it("discards body content when a FILE is converted to a DIRECTORY", async ({
			tmpDir,
		}) => {
			const destDir = path.join(tmpDir, "content-discard");
			await fs.mkdir(destDir, { recursive: true });

			const bodyContent = "this content should be discarded";
			const entries = [
				{
					header: {
						name: "weird-dir/",
						type: "file" as const,
						size: bodyContent.length, // Header claims it has size
					},
					body: bodyContent,
				},
				{
					header: {
						name: "next-file.txt",
						type: "file" as const,
						size: 5,
					},
					body: "hello",
				},
			];

			const tarBuffer = await packTarWeb(entries);
			const unpackStream = unpackTar(destDir);
			await pipeline(Readable.from([tarBuffer]), unpackStream);

			// Check weird-dir is a directory
			const dirPath = path.join(destDir, "weird-dir");
			const dirStats = await fs.stat(dirPath);
			expect(dirStats.isDirectory()).toBe(true);

			// Verify no file was created inside (content was discarded, not treated as file-in-dir)
			const dirContents = await fs.readdir(dirPath);
			expect(dirContents).toHaveLength(0);

			// Verify stream continued correctly to next file
			const nextFilePath = path.join(destDir, "next-file.txt");
			const nextFileContent = await fs.readFile(nextFilePath, "utf-8");
			expect(nextFileContent).toBe("hello");
			expect((await fs.readdir(destDir)).sort()).toEqual([
				"next-file.txt",
				"weird-dir",
			]);
		});

		it("map filters out empty directory names", async ({ tmpDir }) => {
			const sourceDir = path.join(tmpDir, "source");
			await fs.mkdir(path.join(sourceDir, "dir"), { recursive: true });

			const packStream = packTar(sourceDir);
			const packData: Buffer[] = [];
			for await (const chunk of packStream) {
				packData.push(Buffer.from(chunk));
			}

			const extractDir = path.join(tmpDir, "extract");
			const readStream = Readable.from([Buffer.concat(packData)]);

			const unpackStream = unpackTar(extractDir, {
				map(entry) {
					if (entry.name === "dir/") entry.name = ""; // Creates empty name
					return entry;
				},
			});

			// Should complete without hanging (empty entries are filtered out)
			await pipeline(readStream, unpackStream);

			// Should have no files since the only directory entry was filtered out
			try {
				const files = await fs.readdir(extractDir);
				expect(files).toHaveLength(0);
			} catch (error) {
				// If directory doesn't exist because no entries were extracted, that's fine
				expect((error as NodeJS.ErrnoException).code).toBe("ENOENT");
			}
		}, 2000);

		it("handles mapping with subdir extraction", async ({ tmpDir }) => {
			// Create a test archive that mimics GitHub tarball structure
			const sourceDir = path.join(tmpDir, "source");
			const rootDir = path.join(sourceDir, "withastro-starlight-abc123");
			const examplesDir = path.join(rootDir, "examples");
			const basicsDir = path.join(examplesDir, "basics");
			const srcDir = path.join(basicsDir, "src");
			const pagesDir = path.join(srcDir, "pages");

			await fs.mkdir(pagesDir, { recursive: true });
			await fs.writeFile(
				path.join(basicsDir, "package.json"),
				'{"name": "@example/basics", "type": "module"}',
			);
			await fs.writeFile(path.join(pagesDir, "index.mdx"), "# Welcome");

			const packStream = packTar(sourceDir);
			const packData: Buffer[] = [];
			for await (const chunk of packStream) {
				packData.push(Buffer.from(chunk));
			}

			// Reproduce exact giget-core extraction logic
			const extractDir = path.join(tmpDir, "starlight-unpack");
			const readStream = Readable.from([Buffer.concat(packData)]);
			const subdir = "examples/basics/";

			const unpackStream = unpackTar(extractDir, {
				filter(entry) {
					const path = entry.name.split("/").slice(1).join("/");
					if (path === "") return false;
					return path.startsWith(subdir);
				},
				map(entry) {
					let path = entry.name.split("/").slice(1).join("/");
					if (subdir) path = path.slice(subdir.length);
					entry.name = path;
					return entry;
				},
			});

			// This should now work without hanging
			await pipeline(readStream, unpackStream);

			// Verify extraction worked correctly
			const files = await fs.readdir(extractDir, { recursive: true });
			expect(files).toContain("package.json");
			expect(files.some((f) => f.includes("pages"))).toBe(true);
		});
	});

	describe("error handling", () => {
		it("does not detach file close rejections", async ({ tmpDir }) => {
			// Test that file close/futimes errors don't cause unhandled rejections
			// which would crash the process in Node.js >=15

			const destDir = path.join(tmpDir, "extracted");
			const unhandledRejections: Error[] = [];

			// Set up listener for unhandled rejections
			const listener = (reason: Error) => {
				unhandledRejections.push(reason);
			};
			process.on("unhandledRejection", listener);

			try {
				// Create entries with mtime set (triggers futimes in close path)
				const testTime = new Date("2020-01-01T00:00:00Z");
				const entries = [
					{
						header: {
							name: "file1.txt",
							size: 5,
							type: "file" as const,
							mode: 0o644,
							mtime: testTime,
						},
						body: "hello",
					},
					{
						header: {
							name: "file2.txt",
							size: 5,
							type: "file" as const,
							mode: 0o644,
							mtime: testTime,
						},
						body: "world",
					},
				];

				const tarBuffer = await packTarWeb(entries);
				const unpackStream = unpackTar(destDir);

				await pipeline(Readable.from([tarBuffer]), unpackStream);

				// Give Node one event-loop turn to report a detached rejection.
				await nextTurn();

				// Verify no unhandled rejections occurred
				expect(unhandledRejections).toHaveLength(0);

				// Verify files were extracted successfully
				const file1 = await fs.readFile(
					path.join(destDir, "file1.txt"),
					"utf8",
				);
				const file2 = await fs.readFile(
					path.join(destDir, "file2.txt"),
					"utf8",
				);
				expect(file1).toBe("hello");
				expect(file2).toBe("world");
			} finally {
				process.off("unhandledRejection", listener);
			}
		});
	});
});
