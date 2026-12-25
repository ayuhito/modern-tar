import { DIRECTORY, LINK } from "./constants";
import type { TarHeader, UnpackOptions } from "./types";

// Strip the first n components from a path.
const stripPath = (p: string, n: number): string => {
	// Strip the package root without splitting ordinary relative paths.
	if (n === 1 && !p.startsWith("/") && !p.includes("//")) {
		const slash = p.indexOf("/");
		if (slash === -1) return "";
		return p.slice(slash + 1, p.endsWith("/") ? -1 : undefined);
	}

	return p.split("/").filter(Boolean).slice(n).join("/");
};

// The parser hands off a fresh header after recording the body size and padding.
export const transformHeader = (
	header: TarHeader,
	options: UnpackOptions,
	isCancelled?: () => boolean,
): TarHeader | null => {
	const { strip, filter, map } = options;
	if (!strip && !filter && !map) return header;

	// Strip path components.
	if (strip && strip > 0) {
		const newName = stripPath(header.name, strip);
		if (!newName) return null; // Path is fully stripped

		header.name = header.type === DIRECTORY ? `${newName}/` : newName;

		// Strip hardlink and absolute symlink targets. Relative symlinks
		// resolve from their parent directory, not the archive root.
		if (header.linkname) {
			const isAbsolute = header.linkname.startsWith("/");
			if (isAbsolute || header.type === LINK) {
				const stripped = stripPath(header.linkname, strip);
				header.linkname = isAbsolute ? `/${stripped}` : stripped;
			}
		}
	}

	if (filter?.(header) === false) return null;

	// A filter can cancel extraction even when it accepts the entry.
	if (map && isCancelled?.()) return null;

	const result = map ? map(header) : header;

	// Skip entries with empty names, whitespace only names, or paths that would resolve to extraction root.
	if (
		result &&
		(!result.name?.trim() || result.name === "." || result.name === "/")
	) {
		return null;
	}

	return result;
};
