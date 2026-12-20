import { once } from "node:events";
import { createReadStream } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { describe, expect } from "vitest";
import { unpackTar } from "../../../src/fs";
import { packTar, type TarEntry } from "../../../src/web";
import { it } from "../../helpers/test";
import { INVALID_TAR } from "../../web/fixtures";

describe("archive hardening", () => {
	it("rejects nonzero strict trailers without waiting for source closure", async ({
		tmpDir,
	}) => {
		const stream = unpackTar(path.join(tmpDir, "extract"), { strict: true });
		const error = once(stream, "error");
		stream.write(new Uint8Array(1024));
		stream.write(Uint8Array.of(1));
		const [reason] = await error;
		expect(reason.message).toBe("Invalid EOF.");
	});

	describe("malformed archives", () => {
		it.skipIf(process.platform === "win32")(
			"rejects unpacking a tar with an invalid symlink pointing outside",
			async ({ tmpDir }) => {
				const extractDir = path.join(tmpDir, "extracted");
				await fs.mkdir(extractDir, { recursive: true });

				const readStream = createReadStream(INVALID_TAR);
				const unpackStream = unpackTar(extractDir);

				// This fixture contains a symlink 'foo' -> '../' which is a traversal attempt.
				await expect(pipeline(readStream, unpackStream)).rejects.toThrow(
					'Symlink "../" points outside the extraction directory.',
				);
			},
		);
	});
	it("prevents alignment DoS vulnerability in isZeroBlock", async ({
		tmpDir,
	}) => {
		// Verifies that unaligned data chunks don't cause RangeError crashes
		const extractDir = path.join(tmpDir, "extract");
		await fs.mkdir(extractDir, { recursive: true });

		const entries: TarEntry[] = [
			{
				header: { name: "test.txt", type: "file", size: 4 },
				body: "test",
			},
		];

		const tarBuffer = await packTar(entries);

		// Test unaligned chunking that would crash vulnerable version
		let sent = false;
		const unalignedStream = new Readable({
			read() {
				if (!sent) {
					this.push(tarBuffer.subarray(0, 513)); // Unaligned chunk
					this.push(tarBuffer.subarray(513));
					this.push(null);
					sent = true;
				}
			},
		});

		const unpackStream = unpackTar(extractDir);
		await expect(
			pipeline(unalignedStream, unpackStream),
		).resolves.not.toThrow();

		const content = await fs.readFile(
			path.join(extractDir, "test.txt"),
			"utf8",
		);
		expect(content).toBe("test");
	});

	it("keeps PAX metadata separate from object prototypes", async ({
		tmpDir,
	}) => {
		const pax = { ["__proto__"]: "polluted", comment: "test" };
		const archive = await packTar([
			{ header: { name: "entry", size: 0, pax } },
		]);

		let metadata: Record<string, string> | undefined;
		await pipeline(
			Readable.from([archive]),
			unpackTar(tmpDir, {
				strict: true,
				filter(header) {
					metadata = header.pax;
					return true;
				},
			}),
		);

		expect(metadata?.comment).toBe("test");
		expect(Object.getOwnPropertyDescriptor(metadata, "__proto__")?.value).toBe(
			"polluted",
		);
		expect(Object.getPrototypeOf(metadata)).toBe(Object.prototype);
		expect(Object.hasOwn(Object.prototype, "polluted")).toBe(false);
	});

	describe("privilege escalation prevention", () => {
		it("should strip SUID/SGID bits from extracted files", async ({
			tmpDir,
		}) => {
			const destDir = path.join(tmpDir, "suid-check");
			await fs.mkdir(destDir, { recursive: true });

			const entries: TarEntry[] = [
				{
					header: {
						name: "suid-file",
						size: 0,
						type: "file",
						// 0o4755 = SUID + rwxr-xr-x
						mode: 0o4755,
					},
					body: "",
				},
			];

			const tarBuffer = await packTar(entries);
			const unpackStream = unpackTar(destDir);
			await pipeline(Readable.from([tarBuffer]), unpackStream);

			const stats = await fs.stat(path.join(destDir, "suid-file"));

			// Verify SUID bit is stripped (0o4000)
			expect(stats.mode & 0o4000).toBe(0);
			// Verify SGID bit is stripped (0o2000)
			expect(stats.mode & 0o2000).toBe(0);
		});
	});
});
