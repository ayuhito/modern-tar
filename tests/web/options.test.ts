import { describe, expect, it } from "vitest";
import { BLOCK_SIZE } from "../../src/tar/constants";
import { decoder } from "../../src/tar/encoding";
import { transformHeader } from "../../src/tar/options";
import { packTar, unpackTar } from "../../src/web";
import { chunkBytes, streamFromChunks } from "../helpers/bytes";

describe("unpack options", () => {
	it.each([
		["a//b/file.txt", "b/file.txt"],
		["/a/b/file.txt", "b/file.txt"],
		["a/b/file.txt/", "b/file.txt"],
		["pkg/dir\\file.txt", "dir\\file.txt"],
		["C:/pkg/file.txt", "pkg/file.txt"],
		["pkg\\file.txt", undefined],
	] as const)(
		"strips one nonempty slash-delimited component from %s",
		(name, expected) => {
			expect(transformHeader({ name, size: 0 }, { strip: 1 })?.name).toBe(
				expected,
			);
		},
	);

	it.each(["root/dir", "root/dir/", "/root//dir///"])(
		"keeps exactly one directory marker after stripping %s",
		(name) => {
			expect(
				transformHeader({ name, size: 0, type: "directory" }, { strip: 1 })
					?.name,
			).toBe("dir/");
		},
	);

	it("applies strip, filter, and map in that order", () => {
		const calls: string[] = [];
		const result = transformHeader(
			{ name: "root/file.txt", size: 0, mode: 0o600 },
			{
				strip: 1,
				filter(header) {
					calls.push(`filter:${header.name}`);
					return header.name.endsWith(".txt");
				},
				map(header) {
					calls.push(`map:${header.name}`);
					return { ...header, name: `mapped/${header.name}`, mode: 0o644 };
				},
			},
		);

		expect(calls).toEqual(["filter:file.txt", "map:file.txt"]);
		expect(result).toMatchObject({ name: "mapped/file.txt", mode: 0o644 });
	});

	it.each(["", "   ", ".", "/"])("rejects mapped root name %j", (name) => {
		expect(
			transformHeader(
				{ name: "file.txt", size: 0 },
				{ map: (header) => ({ ...header, name }) },
			),
		).toBeNull();
	});

	it("filters and maps buffered entries without changing file data", async () => {
		const archive = await packTar([
			{ header: { name: "root/keep.txt", size: 4 }, body: "keep" },
			{ header: { name: "root/drop.js", size: 4 }, body: "drop" },
		]);
		const entries = await unpackTar(streamFromChunks([archive]), {
			strip: 1,
			filter: (header) => header.name.endsWith(".txt"),
			map: (header) => ({ ...header, name: `mapped/${header.name}` }),
		});

		expect(entries).toHaveLength(1);
		expect(entries[0].header.name).toBe("mapped/keep.txt");
		expect(decoder.decode(entries[0].data)).toBe("keep");
	});

	it("keeps body and padding boundaries when callbacks mutate headers in place", async () => {
		const archive = await packTar([
			{ header: { name: "pkg/skip", size: 3 }, body: "abc" },
			{ header: { name: "pkg/keep", size: 4 }, body: "data" },
			{ header: { name: "pkg/last", size: 2 }, body: "ok" },
		]);
		const entries = await unpackTar(
			streamFromChunks(chunkBytes(archive, 257)),
			{
				strict: true,
				strip: 1,
				filter(header) {
					if (header.name !== "skip") return true;
					header.size = 0;
					return false;
				},
				map(header) {
					if (header.name === "keep") header.size = BLOCK_SIZE + 1;
					return header;
				},
			},
		);

		expect(entries[0].header.size).toBe(BLOCK_SIZE + 1);
		expect(
			entries.map(({ header, data }) => [header.name, decoder.decode(data)]),
		).toEqual([
			["keep", "data"],
			["last", "ok"],
		]);
	});

	it("still rejects truncated filtered bodies in strict mode", async () => {
		const archive = await packTar([
			{ header: { name: "skip", size: 5 }, body: "hello" },
		]);
		const stream = streamFromChunks([
			archive.subarray(0, BLOCK_SIZE + 1),
			archive.subarray(BLOCK_SIZE + 1, BLOCK_SIZE + 3),
		]);

		await expect(
			unpackTar(stream, { strict: true, filter: () => false }),
		).rejects.toThrow("Tar archive is truncated.");
	});

	it("keeps a filter error even when resuming the body would hit a corrupt header", async () => {
		const archive = await packTar([
			{ header: { name: "first", size: 1 }, body: "a" },
			{ header: { name: "second", size: 2 }, body: "bc" },
			{ header: { name: "last", size: 0 } },
		]);
		archive[4 * BLOCK_SIZE] ^= 1;

		// Queue the first body and one byte of the second before the bad header arrives.
		const split = 3 * BLOCK_SIZE + 1;
		const stream = streamFromChunks([
			archive.subarray(0, split),
			archive.subarray(split),
		]);
		const reason = new Error("filter failed");

		await expect(
			unpackTar(stream, {
				strict: true,
				filter(header) {
					if (header.name === "second") throw reason;
					return true;
				},
			}),
		).rejects.toBe(reason);
	});

	it.each(["filter", "map"] as const)(
		"propagates %s callback errors",
		async (callback) => {
			const reason = new Error(`${callback} failed`);
			const fail = (): never => {
				throw reason;
			};
			const archive = await packTar([
				{ header: { name: "file.txt", size: 1 }, body: "x" },
			]);
			const options = callback === "filter" ? { filter: fail } : { map: fail };

			await expect(
				unpackTar(streamFromChunks([archive]), options),
			).rejects.toBe(reason);
		},
	);
});
