import { describe, expect, it } from "vitest";
import { BLOCK_SIZE } from "../../src/tar/constants";
import { unpackTar } from "../../src/web";

describe("web helpers", () => {
	it("rejects malformed input without waiting for the other tee branch", async () => {
		const [archive, sibling] = new ReadableStream<Uint8Array>({
			start(controller) {
				const header = new Uint8Array(BLOCK_SIZE);
				header[0] = 1;
				controller.enqueue(header);
			},
		}).tee();
		try {
			await expect(unpackTar(archive, { strict: true })).rejects.toThrow(
				"Invalid tar header checksum.",
			);
			expect(archive.locked).toBe(false);
		} finally {
			await sibling.cancel();
		}
	});

	it("propagates stream errors", async () => {
		const reason = new Error("stream failed");
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.error(reason);
			},
		});

		await expect(unpackTar(stream)).rejects.toBe(reason);
	});
});
