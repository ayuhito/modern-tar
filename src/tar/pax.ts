import {
	BLOCK_SIZE,
	USTAR_GNAME_SIZE,
	USTAR_LINKNAME_SIZE,
	USTAR_MAX_SIZE,
	USTAR_MAX_UID_GID,
	USTAR_NAME_SIZE,
	USTAR_PREFIX_SIZE,
	USTAR_UNAME_SIZE,
} from "./constants";
import { decoder, encoder } from "./encoding";
import { writeTarHeader } from "./header";
import type { TarHeader } from "./types";

const USTAR_SPLIT_MAX_SIZE = USTAR_PREFIX_SIZE + USTAR_NAME_SIZE + 1;
// biome-ignore lint/suspicious/noControlCharactersInRegex: The full ASCII byte range is intentional.
const NON_ASCII = /[^\x00-\x7f]/;

// Only used synchronously. Neither the PAX body nor a header retains this buffer.
const scratch = new Uint8Array(1024);

const utf8Length = (value: string) => {
	if (!NON_ASCII.test(value)) return value.length;

	const { read, written } = encoder.encodeInto(value, scratch);
	return read === value.length ? written : encoder.encode(value).length;
};

const isUtf8TooLong = (value: string, limit: number) => {
	// UTF-16 length gives cheap lower and upper bounds for UTF-8 bytes.
	if (value.length * 3 <= limit) return false;
	if (value.length > limit) return true;
	return utf8Length(value) > limit;
};

const getPaxRecords = (header: TarHeader) => {
	// Ordinary USTAR entries need no record object.
	let records: Record<string, string> | undefined;
	const set = (key: string, value: string) => {
		records ??= {};
		records[key] = value;
	};

	if (
		isUtf8TooLong(header.name, USTAR_NAME_SIZE) &&
		!findUstarSplit(header.name)
	) {
		set("path", header.name);
	}
	if (header.linkname && isUtf8TooLong(header.linkname, USTAR_LINKNAME_SIZE))
		set("linkpath", header.linkname);

	if (header.uname && isUtf8TooLong(header.uname, USTAR_UNAME_SIZE))
		set("uname", header.uname);
	if (header.gname && isUtf8TooLong(header.gname, USTAR_GNAME_SIZE))
		set("gname", header.gname);
	if (header.uid != null && header.uid > USTAR_MAX_UID_GID)
		set("uid", String(header.uid));
	if (header.gid != null && header.gid > USTAR_MAX_UID_GID)
		set("gid", String(header.gid));

	// Explicit attributes win, except size must match the entry body.
	if (header.pax) records = { ...records, ...header.pax };
	const hasSize = records && Object.hasOwn(records, "size");
	if (header.size > USTAR_MAX_SIZE || hasSize) set("size", String(header.size));

	return records;
};

const encodePaxRecords = (records: Record<string, string>) => {
	let body = "";
	for (const key of Object.keys(records)) {
		const field = ` ${key}=${records[key]}\n`;
		const bytes = utf8Length(field);

		// The length includes its own digits. For 98 bytes, the estimate
		// is 100, which needs three digits, so the actual length is 101.
		const estimate = bytes + String(bytes).length;
		const length = bytes + String(estimate).length;
		body += `${length}${field}`;
	}

	// An explicit but empty pax object has no records to emit.
	return body ? encoder.encode(body) : null;
};

const createPaxHeader = (header: TarHeader, size: number) => {
	// Truncate at byte 100, even when it splits a UTF-8 code point.
	const { written } = encoder.encodeInto(`PaxHeader/${header.name}`, scratch);
	const end = Math.min(written, USTAR_NAME_SIZE);
	const name = decoder.decode(scratch.subarray(0, end));

	return writeTarHeader(
		{
			name,
			size,
			type: "pax-header",
			mode: 0o644,
			mtime: header.mtime,
			uname: header.uname,
			gname: header.gname,
			uid: header.uid,
			gid: header.gid,
		},
		new Uint8Array(BLOCK_SIZE),
	);
};

export function generatePax(header: TarHeader) {
	const records = getPaxRecords(header);
	if (!records) return null;

	const paxBody = encodePaxRecords(records);
	if (!paxBody) return null;

	const paxHeader = createPaxHeader(header, paxBody.length);
	return { paxHeader, paxBody };
}

// Tries to split a long path into a USTAR compatible name and prefix.
// Uses byte lengths to correctly handle multi-byte UTF-8 characters.
export function findUstarSplit(
	path: string,
): { name: string; prefix: string } | null {
	// A USTAR split only applies to UTF-8 paths that overflow name[100] but
	// still fit within prefix[155] + "/" + name[100].
	//
	// Returning null here signals to the caller that a USTAR split is not possible
	// and a PAX record should be used instead.
	if (
		!isUtf8TooLong(path, USTAR_NAME_SIZE) ||
		isUtf8TooLong(path, USTAR_SPLIT_MAX_SIZE)
	)
		return null;

	// Find the rightmost '/' that allows both parts to fit within byte limits.
	for (let i = path.length - 1; i > 0; i--) {
		if (path[i] !== "/") continue;

		const prefix = path.slice(0, i);
		const name = path.slice(i + 1);

		if (
			!isUtf8TooLong(prefix, USTAR_PREFIX_SIZE) &&
			!isUtf8TooLong(name, USTAR_NAME_SIZE)
		)
			return { prefix, name };
	}

	return null; // No valid split point found.
}
