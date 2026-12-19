import { isBodyless } from "./body";
import { CHECKSUM_BASE, validateChecksum, writeChecksum } from "./checksum";
import {
	BLOCK_SIZE_MASK,
	DEFAULT_DIR_MODE,
	DEFAULT_FILE_MODE,
	DIRECTORY,
	FILE,
	FLAGTYPE,
	TYPEFLAG,
	USTAR_GID_OFFSET,
	USTAR_GID_SIZE,
	USTAR_GNAME_OFFSET,
	USTAR_GNAME_SIZE,
	USTAR_LINKNAME_OFFSET,
	USTAR_LINKNAME_SIZE,
	USTAR_MAGIC_OFFSET,
	USTAR_MAGIC_SIZE,
	USTAR_MODE_OFFSET,
	USTAR_MODE_SIZE,
	USTAR_MTIME_OFFSET,
	USTAR_MTIME_SIZE,
	USTAR_NAME_OFFSET,
	USTAR_NAME_SIZE,
	USTAR_PREFIX_OFFSET,
	USTAR_PREFIX_SIZE,
	USTAR_SIZE_OFFSET,
	USTAR_SIZE_SIZE,
	USTAR_TYPEFLAG_OFFSET,
	USTAR_TYPEFLAG_SIZE,
	USTAR_UID_OFFSET,
	USTAR_UID_SIZE,
	USTAR_UNAME_OFFSET,
	USTAR_UNAME_SIZE,
	USTAR_VERSION,
} from "./constants";
import {
	decoder,
	readNumeric,
	readOctal,
	readString,
	writeOctal,
	writeString,
} from "./encoding";
import { findUstarSplit, generatePax } from "./pax";
import type { TarHeader } from "./types";

// Internal header with additional fields needed during parsing.
export interface InternalTarHeader extends TarHeader {
	prefix?: string;
}

// Header overrides for PAX extensions.
export type HeaderOverrides = Omit<Partial<TarHeader>, "mtime"> & {
	// PAX mtime is a float, handle it as a number before converting to Date
	mtime?: number;
	// Allow string indexing for dynamic PAX attributes
	[key: string]: string | number | Record<string, string> | undefined;
};

const USTAR_MAGIC = "ustar\0";
const USTAR_MARKER = USTAR_MAGIC + USTAR_VERSION;

// Avoid decoding the same six bytes for each standard header. Other formats
// need the exact field, including GNU's trailing space.
const readMagic = (block: Uint8Array) => {
	for (let i = 0; i < USTAR_MAGIC_SIZE; i++) {
		if (block[USTAR_MAGIC_OFFSET + i] !== USTAR_MAGIC.charCodeAt(i))
			return readString(block, USTAR_MAGIC_OFFSET, USTAR_MAGIC_SIZE);
	}

	return "ustar";
};

// Write into a zero-filled 512-byte block reserved for this header.
export function writeTarHeader(
	header: TarHeader,
	view: Uint8Array,
): Uint8Array {
	// Entries without a data body (like directories) have a size of 0.
	const size = isBodyless(header) ? 0 : (header.size ?? 0);

	// If a filename is >100 chars, USTAR allows splitting it into a 155-char prefix and a 100-char name.
	let name = header.name;
	let prefix = "";

	// Do not attempt to split if a PAX header is being used for the path.
	if (!header.pax?.path) {
		const split = findUstarSplit(name);
		if (split) {
			name = split.name;
			prefix = split.prefix;
		}
	}

	const mode =
		header.mode ??
		(header.type === DIRECTORY ? DEFAULT_DIR_MODE : DEFAULT_FILE_MODE);
	// Mode has no PAX override.
	if (mode > 0o7777777) throw new Error(`Invalid tar mode: ${mode}`);

	const mtime = Math.floor((header.mtime?.getTime() ?? Date.now()) / 1000);
	const flag = TYPEFLAG[header.type ?? FILE];
	const linkname = header.linkname;

	// Each writer returns the sum of the bytes it wrote, in header order.
	const checksum =
		CHECKSUM_BASE +
		writeString(view, USTAR_NAME_OFFSET, USTAR_NAME_SIZE, name) +
		writeOctal(view, USTAR_MODE_OFFSET, USTAR_MODE_SIZE, mode) +
		writeOctal(view, USTAR_UID_OFFSET, USTAR_UID_SIZE, header.uid ?? 0) +
		writeOctal(view, USTAR_GID_OFFSET, USTAR_GID_SIZE, header.gid ?? 0) +
		writeOctal(view, USTAR_SIZE_OFFSET, USTAR_SIZE_SIZE, size) +
		writeOctal(view, USTAR_MTIME_OFFSET, USTAR_MTIME_SIZE, mtime) +
		writeString(view, USTAR_TYPEFLAG_OFFSET, USTAR_TYPEFLAG_SIZE, flag) +
		writeString(view, USTAR_LINKNAME_OFFSET, USTAR_LINKNAME_SIZE, linkname) +
		writeString(view, USTAR_MAGIC_OFFSET, USTAR_MARKER.length, USTAR_MARKER) +
		writeString(view, USTAR_UNAME_OFFSET, USTAR_UNAME_SIZE, header.uname) +
		writeString(view, USTAR_GNAME_OFFSET, USTAR_GNAME_SIZE, header.gname) +
		writeString(view, USTAR_PREFIX_OFFSET, USTAR_PREFIX_SIZE, prefix);

	writeChecksum(view, checksum);

	return view;
}

// Owner names are often just a few ASCII bytes. Decode the entire field
// as UTF-8 if any byte is non-ASCII.
const readOwner = (block: Uint8Array, offset: number, size: number): string => {
	let name = "";
	const end = offset + size;

	for (let i = offset; i < end; i++) {
		const byte = block[i];
		if (byte === 0) break;
		if (byte > 0x7f) return readString(block, offset, size);
		name += String.fromCharCode(byte);
	}
	return name;
};

// Parses a USTAR format tar header from a 512-byte block.
export function parseUstarHeader(
	block: Uint8Array,
	strict: boolean,
): InternalTarHeader {
	if (strict && !validateChecksum(block)) {
		throw new Error("Invalid tar header checksum.");
	}

	const header: InternalTarHeader = {
		name: readString(block, USTAR_NAME_OFFSET, USTAR_NAME_SIZE),
		mode: readOctal(block, USTAR_MODE_OFFSET, USTAR_MODE_SIZE),
		uid: readNumeric(block, USTAR_UID_OFFSET, USTAR_UID_SIZE),
		gid: readNumeric(block, USTAR_GID_OFFSET, USTAR_GID_SIZE),
		size: readNumeric(block, USTAR_SIZE_OFFSET, USTAR_SIZE_SIZE),
		mtime: new Date(
			readNumeric(block, USTAR_MTIME_OFFSET, USTAR_MTIME_SIZE) * 1000,
		),
		type:
			FLAGTYPE[block[USTAR_TYPEFLAG_OFFSET] as keyof typeof FLAGTYPE] || FILE,
		linkname: readString(block, USTAR_LINKNAME_OFFSET, USTAR_LINKNAME_SIZE),
	};

	if (header.size < 0) throw new Error("Negative tar entry size.");

	const magic = readMagic(block);

	// Both GNU and USTAR formats have uname and gname.
	if (magic.trim() === "ustar") {
		header.uname = readOwner(block, USTAR_UNAME_OFFSET, USTAR_UNAME_SIZE);
		header.gname = readOwner(block, USTAR_GNAME_OFFSET, USTAR_GNAME_SIZE);
	}

	// Only standard USTAR (not GNU tar) has valid prefix field for pathnames.
	// GNU tar uses "ustar  " and repurposes prefix for timestamp metadata.
	if (magic === "ustar")
		header.prefix = readString(block, USTAR_PREFIX_OFFSET, USTAR_PREFIX_SIZE);

	return header;
}
const PAX_MAPPING: Record<
	string,
	[keyof HeaderOverrides, (val: string) => number | string]
> = {
	path: ["name", (v) => v],
	linkpath: ["linkname", (v) => v],
	size: [
		"size",
		(v) => (/^\d+$/.test(v) && Number.isSafeInteger(+v) ? +v : NaN),
	],
	mtime: ["mtime", parseFloat],
	uid: ["uid", (v) => parseInt(v, 10)],
	gid: ["gid", (v) => parseInt(v, 10)],
	uname: ["uname", (v) => v],
	gname: ["gname", (v) => v],
};

// Parses PAX record data into an overrides object.
export function parsePax(buffer: Uint8Array): HeaderOverrides {
	const overrides: HeaderOverrides = Object.create(null);
	const pax: Record<string, string> = Object.create(null);
	let isPax = false;
	let offset = 0;

	while (offset < buffer.length) {
		// Find the first space character to find the length of the record.
		const spaceIndex = buffer.indexOf(32, offset);
		if (spaceIndex === -1) break;

		// The length is the number before the space.
		const length = parseInt(
			decoder.decode(buffer.subarray(offset, spaceIndex)),
			10,
		);

		if (!(length > 0)) break;

		const recordEnd = offset + length;
		const recordStr = decoder.decode(
			buffer.subarray(spaceIndex + 1, recordEnd - 1),
		);

		const equalsIndex = recordStr.indexOf("=");
		if (equalsIndex > 0) {
			const key = recordStr.slice(0, equalsIndex);
			const value = recordStr.slice(equalsIndex + 1);
			pax[key] = value;
			isPax = true;

			if (Object.hasOwn(PAX_MAPPING, key)) {
				const mapping = PAX_MAPPING[key];
				const [targetKey, parser] = mapping;
				const parsedValue = parser(value);

				// Only assign if the value is valid (e.g., not NaN for numbers).
				if (typeof parsedValue === "string" || !Number.isNaN(parsedValue)) {
					(overrides as Record<string, string | number>)[targetKey] =
						parsedValue;
				}
			}
		}

		offset = recordEnd;
	}

	if (isPax) overrides.pax = pax;

	return overrides;
}

// Applies header extension overrides to a parsed USTAR header.
export function applyOverrides(
	header: TarHeader,
	overrides: HeaderOverrides,
): void {
	if (overrides.name !== undefined) header.name = overrides.name;
	if (overrides.linkname !== undefined) header.linkname = overrides.linkname;
	if (overrides.size !== undefined) header.size = overrides.size;
	if (overrides.mtime !== undefined)
		header.mtime = new Date(overrides.mtime * 1000);
	if (overrides.uid !== undefined) header.uid = overrides.uid;
	if (overrides.gid !== undefined) header.gid = overrides.gid;
	if (overrides.uname !== undefined) header.uname = overrides.uname;
	if (overrides.gname !== undefined) header.gname = overrides.gname;
	if (overrides.pax)
		header.pax = Object.assign({}, header.pax ?? {}, overrides.pax);
}

// Gets the appropriate meta header parser for a given entry type.
export function getMetaParser(
	type: string | undefined,
): ((data: Uint8Array) => HeaderOverrides) | undefined {
	switch (type) {
		case "pax-global-header":
		case "pax-header":
			return parsePax;
		case "gnu-long-name":
			return (data) => ({
				name: readString(data, 0, data.length),
			});
		case "gnu-long-link-name":
			return (data) => ({
				linkname: readString(data, 0, data.length),
			});
		default:
			return undefined;
	}
}

export const writeHeaderBlocks = (
	header: TarHeader,
	emit: (chunk: Uint8Array) => void,
	block: Uint8Array,
): void => {
	const base = writeTarHeader(header, block);
	const pax = generatePax(header);
	if (pax) {
		const padding = -pax.paxBody.length & BLOCK_SIZE_MASK;
		emit(pax.paxHeader);
		emit(pax.paxBody);
		if (padding) emit(new Uint8Array(padding));
	}
	emit(base);
};
