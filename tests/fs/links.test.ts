import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Readable } from "node:stream";
import { finished, pipeline } from "node:stream/promises";

import { describe, expect } from "vitest";
import { packTar, unpackTar } from "../../src/fs";
import { packTar as packTarWeb } from "../../src/web";
import { it } from "../helpers/test";
import { writeChunk } from "./security/helpers";

const linkEntry = (
	type: "link" | "symlink",
	name: string,
	linkname: string,
) => ({ header: { name, linkname, size: 0, type } });

describe("links", () => {
	it.skipIf(process.platform === "win32")(
		"handles symlinks",
		async ({ tmpDir }) => {
			const sourceDir = path.join(tmpDir, "source");
			await fs.mkdir(sourceDir, { recursive: true });

			// Create a file and a symlink to it
			const targetFile = path.join(sourceDir, ".gitignore");
			const linkFile = path.join(sourceDir, "link");

			await fs.writeFile(targetFile, "node_modules/\n");
			await fs.symlink(".gitignore", linkFile);

			const destDir = path.join(tmpDir, "extracted");
			const packStream = packTar(sourceDir);
			const unpackStream = unpackTar(destDir);

			await pipeline(packStream, unpackStream);

			const files = (await fs.readdir(destDir)).sort();
			expect(files).toEqual([".gitignore", "link"]);

			const copiedLinkPath = path.join(destDir, "link");
			const linkStat = await fs.lstat(copiedLinkPath);
			expect(linkStat.isSymbolicLink()).toBe(true);

			const linkTarget = await fs.readlink(copiedLinkPath);
			expect(linkTarget).toBe(".gitignore");
		},
	);

	it.skipIf(process.platform === "win32")(
		"removes invalid symlinks across batches and reports the first error in archive order",
		async ({ tmpDir }) => {
			const archive = await packTarWeb([
				linkEntry("symlink", "first", "first-hop/.."),
				linkEntry("symlink", "second", "second-hop/.."),
				linkEntry("symlink", "through-first", "first"),
				linkEntry("symlink", "first-hop", "."),
				linkEntry("symlink", "second-hop", "."),
			]);

			await expect(
				pipeline(
					Readable.from([archive]),
					unpackTar(tmpDir, { concurrency: 2 }),
				),
			).rejects.toThrow(
				'Symlink "first-hop/.." points outside the extraction directory.',
			);

			expect((await fs.readdir(tmpDir)).sort()).toEqual([
				"first-hop",
				"second-hop",
			]);
		},
	);

	it.skipIf(process.platform === "win32")(
		"cleans up invalid symlinks without creating deferred hardlinks on cancellation",
		async ({ tmpDir }) => {
			await fs.writeFile(path.join(tmpDir, "target"), "ok");
			const archive = await packTarWeb([
				linkEntry("symlink", "loop", "loop"),
				linkEntry("symlink", "safe", "target"),
				linkEntry("symlink", "through-loop", "loop"),
				linkEntry("link", "deferred", "target"),
				{ header: { name: "stop", size: 0 } },
			]);
			const reason = new Error("cancelled");
			const stream = unpackTar(tmpDir, {
				concurrency: 2,
				filter({ name }) {
					if (name === "stop") stream.destroy(reason);
					return true;
				},
			});

			await expect(pipeline(Readable.from([archive]), stream)).rejects.toBe(
				reason,
			);
			expect((await fs.readdir(tmpDir)).sort()).toEqual(["safe", "target"]);
			expect(await fs.readFile(path.join(tmpDir, "safe"), "utf8")).toBe("ok");
		},
	);

	it.skipIf(process.platform === "win32")(
		"reports invalid symlinks when destroyed without an error after a write",
		async ({ tmpDir }) => {
			const stream = unpackTar(tmpDir);
			await writeChunk(
				stream,
				await packTarWeb([linkEntry("symlink", "loop", "loop")]),
			);
			const done = finished(stream);
			stream.destroy();
			await expect(done).rejects.toMatchObject({ code: "ELOOP" });
			expect(await fs.readdir(tmpDir)).toEqual([]);
		},
	);

	it.skipIf(process.platform === "win32")(
		"dereferences symlinks when specified",
		async ({ tmpDir }) => {
			const sourceDir = path.join(tmpDir, "source");
			await fs.mkdir(sourceDir, { recursive: true });

			// Create a file and a symlink to it
			const targetFile = path.join(sourceDir, ".gitignore");
			const linkFile = path.join(sourceDir, "link");

			await fs.writeFile(targetFile, "node_modules/\n");
			await fs.symlink(".gitignore", linkFile);

			const destDir = path.join(tmpDir, "extracted");
			const packStream = packTar(sourceDir, { dereference: true });
			const unpackStream = unpackTar(destDir);

			await pipeline(packStream, unpackStream);

			const files = (await fs.readdir(destDir)).sort();
			expect(files).toEqual([".gitignore", "link"]);

			const copiedLinkPath = path.join(destDir, "link");
			const linkStat = await fs.lstat(copiedLinkPath);
			expect(linkStat.isSymbolicLink()).toBe(false); // It should be a file now
			expect(linkStat.isFile()).toBe(true);

			const originalContent = await fs.readFile(targetFile);
			const copiedContent = await fs.readFile(copiedLinkPath);
			expect(copiedContent).toEqual(originalContent);
		},
	);

	it.skipIf(process.platform === "win32")(
		"handles hard links",
		async ({ tmpDir }) => {
			const sourceDir = path.join(tmpDir, "source");
			await fs.mkdir(sourceDir, { recursive: true });

			// Create a file and a hard link to it
			const originalFilePath = path.join(sourceDir, "hardlink-a.txt");
			const hardlinkPath = path.join(sourceDir, "hardlink-b.txt");

			await fs.writeFile(originalFilePath, "hardlink test content\n");
			await fs.link(originalFilePath, hardlinkPath);

			const destDir = path.join(tmpDir, "extracted");
			const packStream = packTar(sourceDir);
			const unpackStream = unpackTar(destDir);

			await pipeline(packStream, unpackStream);

			const originalExtractedPath = path.join(destDir, "hardlink-a.txt");
			const hardlinkExtractedPath = path.join(destDir, "hardlink-b.txt");

			const stat1 = await fs.stat(originalExtractedPath);
			const stat2 = await fs.stat(hardlinkExtractedPath);

			// Check that they point to the same inode
			expect(stat1.ino).toBe(stat2.ino);
			// Check that the link count is 2
			expect(stat1.nlink).toBe(2);
			expect(stat2.nlink).toBe(2);

			const content = await fs.readFile(hardlinkExtractedPath, "utf-8");
			const originalContent = await fs.readFile(originalFilePath, "utf-8");
			expect(content).toBe(originalContent);
		},
	);

	it.skipIf(process.platform === "win32")(
		"creates hardlink chains with concurrency one",
		async ({ tmpDir }) => {
			const destDir = path.join(tmpDir, "extracted");
			const tarBuffer = await packTarWeb([
				{
					header: { name: "target.txt", size: 6, type: "file" },
					body: "target",
				},
				linkEntry("link", "first.txt", "target.txt"),
				linkEntry("link", "second.txt", "first.txt"),
			]);

			await pipeline(
				Readable.from([tarBuffer]),
				unpackTar(destDir, { concurrency: 1 }),
			);

			const targetStat = await fs.stat(path.join(destDir, "target.txt"));
			const firstStat = await fs.stat(path.join(destDir, "first.txt"));
			const secondStat = await fs.stat(path.join(destDir, "second.txt"));
			expect(firstStat.ino).toBe(targetStat.ino);
			expect(secondStat.ino).toBe(targetStat.ino);
		},
	);

	it.skipIf(process.platform === "win32")(
		"preserves symlink timestamps",
		async ({ tmpDir }) => {
			const sourceDir = path.join(tmpDir, "source");
			await fs.mkdir(sourceDir, { recursive: true });

			const targetFile = path.join(sourceDir, "target.txt");
			const linkFile = path.join(sourceDir, "link");

			await fs.writeFile(targetFile, "content");
			await fs.symlink("target.txt", linkFile);

			// Set a specific timestamp on the symlink
			const testTime = new Date("2023-01-01T12:00:00Z");
			await fs.lutimes(linkFile, testTime, testTime);

			const destDir = path.join(tmpDir, "extracted");
			const packStream = packTar(sourceDir);
			const unpackStream = unpackTar(destDir);

			await pipeline(packStream, unpackStream);

			const extractedLink = path.join(destDir, "link");
			const linkStat = await fs.lstat(extractedLink);

			// Check that it's still a symlink and has approximately the right timestamp
			expect(linkStat.isSymbolicLink()).toBe(true);
			// Note: Due to platform differences and tar precision, we check within a reasonable range
			const timeDiff = Math.abs(linkStat.mtime.getTime() - testTime.getTime());
			expect(timeDiff).toBeLessThan(2000); // Within 2 seconds
		},
	);

	it.skipIf(process.platform === "win32")(
		"replaces existing link leaves",
		async ({ tmpDir }) => {
			const sourceDir = path.join(tmpDir, "source");
			await fs.mkdir(sourceDir, { recursive: true });

			const targetPath = path.join(sourceDir, "target.txt");
			await fs.writeFile(targetPath, "target\n");
			await fs.symlink("target.txt", path.join(sourceDir, "link.txt"));
			await fs.link(targetPath, path.join(sourceDir, "hardlink.txt"));

			const destDir = path.join(tmpDir, "extracted");

			await pipeline(packTar(sourceDir), unpackTar(destDir));
			await pipeline(packTar(sourceDir), unpackTar(destDir));

			expect(await fs.readlink(path.join(destDir, "link.txt"))).toBe(
				"target.txt",
			);

			const targetStat = await fs.stat(path.join(destDir, "target.txt"));
			const hardlinkStat = await fs.stat(path.join(destDir, "hardlink.txt"));
			expect(hardlinkStat.ino).toBe(targetStat.ino);
		},
	);
});
