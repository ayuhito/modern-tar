import { readFile } from "node:fs/promises";
import * as path from "node:path";
import { Readable } from "node:stream";
import { arrayBuffer } from "node:stream/consumers";
import { pipeline } from "node:stream/promises";
import { describe, expect } from "vitest";
import { packTar, unpackTar } from "../../src/fs";
import { createOperationQueue } from "../../src/fs/concurrency";
import { createDeferred } from "../helpers/deferred";
import { it } from "../helpers/test";
import { writeTree } from "../helpers/tree";

describe("filesystem concurrency", () => {
	it("passes a failed operation's slot to the next task before going idle", async () => {
		const queue = createOperationQueue(1);
		const reason = new Error("failed");
		const resume = createDeferred();
		const events: string[] = [];
		const failed = queue.add(() => {
			throw reason;
		});
		const next = queue.add(async () => {
			await resume.promise;
			events.push("second");
		});
		const last = queue.add(async () => events.push("third"));
		const idle = queue.onIdle().then(() => events.push("idle"));

		await expect(failed).rejects.toBe(reason);
		resume.resolve();
		await Promise.all([next, last, idle]);
		expect(events).toEqual(["second", "third", "idle"]);
	});

	it.for([-1, 1.5, Number.NaN, Infinity])(
		"rejects invalid concurrency %s before starting work",
		(concurrency, { tmpDir }) => {
			expect(() => packTar([], { concurrency })).toThrow(TypeError);
			expect(() => unpackTar(tmpDir, { concurrency })).toThrow(TypeError);
		},
	);

	it.for([0, 1])(
		"packs and extracts with concurrency %s",
		async (concurrency, { tmpDir }) => {
			const source = [
				{ type: "content" as const, target: "file", content: "data" },
			];
			await pipeline(
				packTar(source, { concurrency }),
				unpackTar(tmpDir, { concurrency }),
			);
			expect(await readFile(path.join(tmpDir, "file"), "utf8")).toBe("data");
		},
	);

	it("extracts the same archive concurrently", async ({ tmpDir }) => {
		const source = await writeTree(path.join(tmpDir, "source"), {
			"nested/file.txt": "content",
		});
		const archive = new Uint8Array(await arrayBuffer(packTar(source)));

		await Promise.all(
			Array.from({ length: 10 }, async (_, index) => {
				const destination = path.join(tmpDir, `extract-${index}`);
				await pipeline(Readable.from([archive]), unpackTar(destination));
				expect(
					await readFile(path.join(destination, "nested", "file.txt"), "utf8"),
				).toBe("content");
			}),
		);
	});

	it("propagates cancellation while an archive source is paused", async ({
		tmpDir,
	}) => {
		const source = await writeTree(path.join(tmpDir, "source"), {
			"file.txt": "content",
		});
		const archive = new Uint8Array(await arrayBuffer(packTar(source)));
		const firstFragmentRead = createDeferred();
		const resume = createDeferred();
		async function* fragments() {
			yield archive.subarray(0, 512);
			firstFragmentRead.resolve();
			await resume.promise;
			yield archive.subarray(512);
		}

		const output = unpackTar(path.join(tmpDir, "extract"));
		const extraction = pipeline(Readable.from(fragments()), output);
		await firstFragmentRead.promise;

		output.destroy(new Error("cancelled"));
		resume.resolve();

		await expect(extraction).rejects.toThrow("cancelled");
	});

	it("accepts an empty archive pipeline", async ({ tmpDir }) => {
		const source = await writeTree(path.join(tmpDir, "source"), {});
		await pipeline(packTar(source), unpackTar(path.join(tmpDir, "extract")));
	});
});
