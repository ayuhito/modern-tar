import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import {
	BLOCK_SIZE,
	USTAR_MAX_SIZE,
	USTAR_MAX_UID_GID,
} from "../../src/tar/constants";
import { decoder, encoder } from "../../src/tar/encoding";
import {
	applyOverrides,
	parsePax,
	parseUstarHeader,
} from "../../src/tar/header";
import { generatePax } from "../../src/tar/pax";
import { createUnpacker } from "../../src/tar/unpacker";
import { packTar, unpackTar } from "../../src/web";
import { createTarHeader } from "../helpers/packer";
import { PAX_TAR, UNICODE_TAR } from "../web/fixtures";

const paxEntry = (
	type: "pax-header" | "pax-global-header",
	pax: Record<string, string>,
) => {
	const entry = generatePax({ name: "meta", size: 0, pax });
	if (!entry) throw new Error("Expected PAX data");
	entry.header.type = type;
	return entry;
};

describe("PAX format", () => {
	it.each([false, true])(
		"waits for an incomplete metadata block until input ends (strict: %s)",
		(strict) => {
			const unpacker = createUnpacker({ strict });
			unpacker.write(
				createTarHeader({ name: "meta", type: "pax-header", size: 8 }),
			);
			unpacker.write(new Uint8Array(BLOCK_SIZE - 1));
			expect(unpacker.readHeader()).toBeNull();

			unpacker.end();
			if (strict)
				expect(() => unpacker.readHeader()).toThrow(
					"Tar archive is truncated.",
				);
			else expect(unpacker.readHeader()).toBeUndefined();
		},
	);

	it.each([
		[new Date(-1), "-1"],
		[new Date(0), undefined],
		[new Date(USTAR_MAX_SIZE * 1000 + 999), undefined],
		[new Date((USTAR_MAX_SIZE + 1) * 1000), String(USTAR_MAX_SIZE + 1)],
		[new Date("2300-01-01T00:00:00Z"), "10413792000"],
	] as const)(
		"packs %s with PAX only outside the USTAR time range",
		async (mtime, paxTime) => {
			const archive = await packTar([
				{ header: { name: "dated", size: 3, mtime }, body: "abc" },
				{ header: { name: "next", size: 0, mtime: new Date(0) } },
			]);
			expect(archive.length).toBe((paxTime === undefined ? 5 : 7) * BLOCK_SIZE);
			const [entry, next] = await unpackTar(archive, { strict: true });
			expect(entry.header.name).toBe("dated");
			expect(entry.header.mtime?.getTime()).toBe(
				Math.floor(mtime.getTime() / 1000) * 1000,
			);
			expect(entry.header.pax?.mtime).toBe(paxTime);
			expect(decoder.decode(entry.data)).toBe("abc");
			expect(next.header).toMatchObject({ name: "next", mtime: new Date(0) });
		},
	);

	it("honors an explicit PAX mtime for a pre-epoch entry", async () => {
		const [entry] = await unpackTar(
			await packTar([
				{
					header: {
						name: "file",
						size: 0,
						mtime: new Date(-1000),
						pax: { mtime: "2.125" },
					},
				},
			]),
			{ strict: true },
		);
		expect(entry.header.mtime).toEqual(new Date(2125));
	});

	it.each([
		{ mtime: new Date(NaN) },
		{ uid: -1 },
		{ gid: 1.5 },
		{ mode: 0.5 },
		{ mode: USTAR_MAX_UID_GID + 1 },
		{ uid: Number.MAX_SAFE_INTEGER + 1 },
	])("rejects unrepresentable metadata %o", async (fields) => {
		await expect(
			packTar([{ header: { name: "file", size: 0, ...fields } }]),
		).rejects.toThrow();
	});

	it.each(["0", "1024", "invalid"])(
		"uses the body size instead of PAX size %s",
		async (size) => {
			const pax = Object.freeze({ size, comment: "preserved" });
			const body = createTarHeader({ name: "not-an-entry", size: 0 });
			const entries = await unpackTar(
				await packTar([
					{ header: { name: "file", size: body.length, pax }, body },
					{ header: { name: "next", size: 1 }, body: "x" },
				]),
			);
			expect(entries.map(({ header }) => header.name)).toEqual([
				"file",
				"next",
			]);
			expect(entries[0].data).toEqual(body);
			expect(entries[0].header.pax).toEqual({
				size: String(body.length),
				comment: "preserved",
			});
		},
	);

	it("reads external PAX fixtures", async () => {
		const [unicode] = await unpackTar(await readFile(UNICODE_TAR));
		expect(unicode.header).toMatchObject({
			name: "høstål.txt",
			pax: { path: "høstål.txt" },
		});
		expect(decoder.decode(unicode.data)).toBe("høllø\n");

		const [custom] = await unpackTar(await readFile(PAX_TAR));
		expect(custom.header).toMatchObject({
			name: "pax.txt",
			pax: { path: "pax.txt", special: "sauce" },
		});
	});

	it.each([
		["linkname", "x".repeat(100), false],
		["linkname", "x".repeat(101), true],
		["linkname", "é".repeat(50), false],
		["linkname", "é".repeat(51), true],
		["linkname", "🚀".repeat(25), false],
		["linkname", "🚀".repeat(26), true],
		["uname", "x".repeat(32), false],
		["uname", "x".repeat(33), true],
		["gname", "\ud800".repeat(10), false],
		["gname", "\ud800".repeat(11), true],
		["name", "가".repeat(33), false],
		["name", "가".repeat(34), true],
		["linkname", "가".repeat(33), false],
		["linkname", "가".repeat(34), true],
	] as const)(
		"selects PAX for %s values by UTF-8 bytes",
		(field, value, expected) => {
			const generated = generatePax({
				name: "entry",
				size: 0,
				[field]: value,
			});
			expect(generated !== null).toBe(expected);
		},
	);

	it("preserves fields that exceed USTAR limits", async () => {
		const name = "x".repeat(101);
		const linkname = "target=".padEnd(101, "x");
		const uname = "u".repeat(33);
		const gname = "g".repeat(33);
		const uid = USTAR_MAX_UID_GID + 1;
		const [entry] = await unpackTar(
			await packTar([
				{
					header: {
						name,
						size: 0,
						type: "symlink",
						linkname,
						uname,
						gname,
						uid,
						pax: { comment: "custom" },
					},
				},
			]),
		);

		expect(entry.header).toMatchObject({ name, linkname, uname, gname, uid });
		expect(entry.header.pax).toMatchObject({
			path: name,
			linkpath: linkname,
			uname,
			gname,
			uid: String(uid),
			comment: "custom",
		});
	});

	it("keeps bodyless entries aligned when PAX supplies a size", async () => {
		const entries = await unpackTar(
			await packTar([
				{
					header: {
						name: "link",
						size: 0,
						type: "symlink",
						linkname: "target",
						pax: { size: String(BLOCK_SIZE) },
					},
				},
				{ header: { name: "next.txt", size: 1 }, body: "x" },
			]),
		);

		expect(entries.map(({ header }) => [header.name, header.size])).toEqual([
			["link", 0],
			["next.txt", 1],
		]);
		expect(entries[0].header.pax?.size).toBe("0");
	});

	it("does not carry local PAX size through GNU metadata", async () => {
		const paxArchive = await packTar([
			{
				header: {
					name: "ignored",
					size: BLOCK_SIZE,
					pax: { size: String(BLOCK_SIZE) },
				},
				body: new Uint8Array(BLOCK_SIZE),
			},
		]);
		const longName = `${"long/".repeat(20)}file.txt`;
		const longNameBytes = encoder.encode(`${longName}\0`);
		const longNameBlock = new Uint8Array(BLOCK_SIZE);
		longNameBlock.set(longNameBytes);
		const gnuHeader = createTarHeader({
			name: "././@LongLink",
			type: "gnu-long-name",
			size: longNameBytes.length,
		});
		const fileArchive = await packTar([
			{ header: { name: "short.txt", size: 5 }, body: "hello" },
		]);
		const archive = new Uint8Array(BLOCK_SIZE * 4 + fileArchive.length);
		archive.set(paxArchive.subarray(0, BLOCK_SIZE * 2));
		archive.set(gnuHeader, BLOCK_SIZE * 2);
		archive.set(longNameBlock, BLOCK_SIZE * 3);
		archive.set(fileArchive, BLOCK_SIZE * 4);

		const [entry] = await unpackTar(archive);
		expect(entry.header).toMatchObject({ name: longName, size: 5 });
		expect(decoder.decode(entry.data)).toBe("hello");
	});

	it("parses empty and newline-containing custom values", async () => {
		const [entry] = await unpackTar(
			await packTar([
				{
					header: {
						name: "custom.txt",
						size: 1,
						pax: { empty: "", comment: "line one\nline two\t🚀" },
					},
					body: "x",
				},
			]),
		);

		expect(entry.header.pax).toMatchObject({
			empty: "",
			comment: "line one\nline two\t🚀",
		});
	});

	it("counts UTF-8 bytes across length digit boundaries and large records", () => {
		const x = "長".repeat(31);
		const y = `${x}a`;
		const z = "長".repeat(400);
		const generated = generatePax({ name: "file", size: 0, pax: { x, y, z } });

		expect(decoder.decode(generated?.body)).toBe(
			`99 x=${x}\n101 y=${y}\n1208 z=${z}\n`,
		);
	});

	it("leaves the USTAR prefix empty when an explicit PAX path wins", async () => {
		const name = `${"a".repeat(100)}/file`;
		const pax = { path: "override" };
		const archive = await packTar([{ header: { name, size: 0, pax } }]);

		// The file header follows the PAX header and one block of attributes.
		const block = archive.subarray(2 * BLOCK_SIZE, 3 * BLOCK_SIZE);
		expect(parseUstarHeader(block, true).prefix).toBe("");
		const [entry] = await unpackTar(archive, { strict: true });
		expect(entry.header.name).toBe(pax.path);
	});

	it("truncates the PAX header name at byte 100 without leaking earlier names", async () => {
		const prefix = "a".repeat(89);
		const pax = { comment: "test" };
		const archive = await packTar([
			{ header: { name: `${prefix}🚀`, size: 0, pax } },
			{ header: { name: "b", size: 0, pax } },
		]);

		// Each empty entry has a PAX header, one PAX body block and a file header.
		const first = archive.subarray(0, BLOCK_SIZE);
		const second = archive.subarray(3 * BLOCK_SIZE, 4 * BLOCK_SIZE);

		// Replacing the split code point with U+FFFD pushes the name past 100 bytes.
		expect(parseUstarHeader(first, true)).toMatchObject({
			prefix: "PaxHeader",
			name: `${prefix}\uFFFD`,
		});
		expect(parseUstarHeader(second, true).name).toBe("PaxHeader/b");
	});

	it("maps numeric PAX overrides onto a header", () => {
		const size = USTAR_MAX_SIZE + 1;
		const gid = USTAR_MAX_UID_GID + 1;
		const generated = generatePax({
			name: "large.bin",
			size,
			gid,
			pax: { mtime: "12345.678", size: "0" },
		});
		if (!generated) throw new Error("Expected PAX data");

		const header = { name: "large.bin", size: 0 };
		applyOverrides(header, parsePax(generated.body));

		expect(header).toMatchObject({
			size,
			gid,
			mtime: new Date(12345.678 * 1000),
		});
	});

	it("lets PAX clear the user name and set the user ID to zero", async () => {
		const header = { name: "file", size: 0, uid: 42, uname: "user" };
		const pax = { uid: "0", uname: "" };
		const archive = await packTar([{ header: { ...header, pax } }]);

		const [entry] = await unpackTar(archive, { strict: true });
		expect(entry.header).toMatchObject({ uid: 0, uname: "" });
	});

	it("overrides global PAX attributes for one entry only", async () => {
		const globals = { comment: "global", ["__proto__"]: "data" };
		const archive = await packTar([
			paxEntry("pax-global-header", globals),
			{ header: { name: "first", size: 0 } },
			{ header: { name: "second", size: 0, pax: { comment: "local" } } },
			{ header: { name: "third", size: 0 } },
		]);

		const entries = await unpackTar(archive, { strict: true });
		const attributes = entries.map(({ header }) => header.pax);
		expect(attributes).toEqual([
			globals,
			{ ...globals, comment: "local" },
			globals,
		]);
		expect(attributes[0]).not.toBe(attributes[2]);
	});

	it.each([
		["pax-global-header", 512],
		["pax-global-header", 513],
		["pax-header", 513],
	] as const)("bounds global attributes (%s, %i keys)", async (type, count) => {
		const pax = Object.fromEntries(
			Array.from({ length: count }, (_, i) => [`key${i}`, "value"]),
		);
		const archive = await packTar([
			paxEntry(type, pax),
			{ header: { name: "file", size: 0 } },
		]);

		for (const strict of [false, true]) {
			const result = unpackTar(archive, { strict });
			if (type === "pax-global-header" && count > 512) {
				await expect(result).rejects.toThrow("Too many global attributes");
			} else {
				expect((await result)[0].header.pax).toEqual(pax);
			}
		}
	});

	it.each([
		"-100 path=value\n",
		"1 path=value\n",
		"99 path=value\n",
		"13x path=bad\n",
		"12 path=bad!",
	])("stops at a malformed PAX record %j", (invalid) => {
		const records = encoder.encode(`12 path=dir\n${invalid}12 path=end\n`);
		expect(parsePax(records).name).toBe("dir");
	});

	it("rejects metadata bodies above the parser limit", () => {
		for (const strict of [false, true]) {
			const unpacker = createUnpacker({ strict });
			unpacker.write(
				createTarHeader({
					name: "meta",
					type: "pax-header",
					size: 8 * 1024 * 1024 + 1,
				}),
			);
			expect(() => unpacker.readHeader()).toThrow(
				"Tar metadata entry exceeds maximum size",
			);
		}
	});
});
