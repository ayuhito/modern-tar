import { describe, expect, it } from "vitest";
import { decoder, encoder } from "../../src/tar/encoding";
import { packTar, type TarEntry, unpackTar } from "../../src/web";
import { streamFromChunks } from "../helpers/bytes";

const bodyCases: readonly (readonly [string, () => TarEntry["body"]])[] = [
	["string", () => "content"],
	["Uint8Array", () => encoder.encode("content")],
	["ArrayBuffer", () => encoder.encode("content").buffer],
	["Blob", () => new Blob(["content"])],
	["ReadableStream", () => streamFromChunks([encoder.encode("content")])],
];

describe("packTar", () => {
	it("keeps headers distinct across batches and PAX records", async () => {
		const entries = Array.from({ length: 257 }, (_, i) => ({
			header: { name: i === 127 ? "長".repeat(100) : `file-${i}`, size: 0 },
		}));

		const parsed = await unpackTar(await packTar(entries), { strict: true });
		expect(parsed.map(({ header }) => header.name)).toEqual(
			entries.map(({ header }) => header.name),
		);
	});

	it("preserves a file header and body", async () => {
		const mtime = new Date(1_387_580_181_000);
		const [entry] = await unpackTar(
			await packTar([
				{
					header: {
						name: "test.txt",
						size: 12,
						mode: 0o644,
						uid: 501,
						gid: 20,
						uname: "maf",
						gname: "staff",
						mtime,
					},
					body: "hello world\n",
				},
			]),
		);

		expect(entry.header).toMatchObject({
			name: "test.txt",
			size: 12,
			mode: 0o644,
			uid: 501,
			gid: 20,
			uname: "maf",
			gname: "staff",
			mtime,
		});
		expect(decoder.decode(entry.data)).toBe("hello world\n");
	});

	it("preserves bodyless and special entry types", async () => {
		const headers = [
			{ name: "directory/", size: 0, type: "directory" as const },
			{
				name: "symlink",
				size: 0,
				type: "symlink" as const,
				linkname: "target",
			},
			{ name: "hardlink", size: 0, type: "link" as const, linkname: "target" },
			{ name: "character", size: 0, type: "character-device" as const },
			{ name: "block", size: 0, type: "block-device" as const },
			{ name: "fifo", size: 0, type: "fifo" as const },
		];
		const entries = await unpackTar(
			await packTar(headers.map((header) => ({ header }))),
		);

		expect(entries.map(({ header }) => header.type)).toEqual(
			headers.map(({ type }) => type),
		);
		expect(entries.every((entry) => entry.header.size === 0)).toBe(true);
		expect(entries.every((entry) => entry.data === undefined)).toBe(true);
	});

	it.each(bodyCases)("accepts %s bodies", async (_name, createBody) => {
		const body = createBody();
		const [entry] = await unpackTar(
			await packTar([
				{
					header: { name: "body.txt", size: 7 },
					body,
				} as TarEntry,
			]),
		);

		expect(decoder.decode(entry.data)).toBe("content");
	});

	it.each([null, undefined])(
		"accepts an absent body %s for empty files",
		async (body) => {
			const [entry] = await unpackTar(
				await packTar([{ header: { name: "empty", size: 0 }, body }]),
			);
			expect(entry.data).toEqual(new Uint8Array(0));
		},
	);

	it.each([
		["boolean", true],
		["object", {}],
		["number", 123],
		["symbol", Symbol("body")],
		["function", () => {}],
		["date", new Date(0)],
	] as const)("rejects %s bodies", async (_name, body) => {
		await expect(
			packTar([
				{
					header: { name: "invalid", size: 0 },
					// biome-ignore lint/suspicious/noExplicitAny: Runtime validation contract.
					body: body as any,
				},
			]),
		).rejects.toThrow('Unsupported content type for entry "invalid"');
	});

	it("keeps buffered, streamed and Blob bodies in archive order", async () => {
		const archive = await packTar([
			{ header: { name: "first", size: 3 }, data: Uint8Array.of(1, 2, 3) },
			{
				header: { name: "second", size: 3 },
				body: streamFromChunks([
					Uint8Array.of(4),
					new Uint8Array(0),
					Uint8Array.of(5, 6),
				]),
			},
			{ header: { name: "third", size: 2 }, body: new Blob(["hi"]) },
			{ header: { name: "last", size: 1 }, body: "!" },
		]);

		const entries = await unpackTar(archive, { strict: true });
		expect(entries.map((entry) => entry.data)).toEqual([
			Uint8Array.of(1, 2, 3),
			Uint8Array.of(4, 5, 6),
			encoder.encode("hi"),
			encoder.encode("!"),
		]);
	});

	it.each([
		[1, "exceeds given size"],
		[3, "Size mismatch"],
	] as const)(
		"checks declared size %i for buffered bodies",
		async (size, error) => {
			await expect(
				packTar([
					{ header: { name: "file", size }, body: Uint8Array.of(1, 2) },
				]),
			).rejects.toThrow(error);
		},
	);

	it("cancels the input stream on an invalid body chunk", async () => {
		let reason: unknown;
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				// @ts-expect-error Invalid stream input must fail before being buffered.
				controller.enqueue(new Uint16Array(0));
			},
			cancel(error) {
				reason = error;
				throw new Error("cleanup failed");
			},
		});

		await expect(
			packTar([{ header: { name: "stream", size: 2 }, body }]),
		).rejects.toThrow("Expected a Uint8Array body chunk");
		expect(reason).toBeInstanceOf(TypeError);
	});

	it("propagates body stream errors", async () => {
		const reason = new Error("body failed");
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.error(reason);
			},
		});

		await expect(
			packTar([{ header: { name: "stream", size: 1 }, body }]),
		).rejects.toBe(reason);
	});
});
