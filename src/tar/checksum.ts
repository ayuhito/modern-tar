import {
	BLOCK_SIZE,
	USTAR_CHECKSUM_OFFSET,
	USTAR_CHECKSUM_SIZE,
} from "./constants";
import { readOctal, writeOctal } from "./encoding";

const CHECKSUM_SPACE = 32;

// The checksum field counts as eight spaces, regardless of its contents.
// Both ranges (148 and 356 bytes) are multiples of four, even for unaligned views.
const checksum = (block: Uint8Array): number => {
	let sum = USTAR_CHECKSUM_SIZE * CHECKSUM_SPACE;

	for (let i = 0; i < USTAR_CHECKSUM_OFFSET; i += 4)
		sum += block[i] + block[i + 1] + block[i + 2] + block[i + 3];

	for (
		let i = USTAR_CHECKSUM_OFFSET + USTAR_CHECKSUM_SIZE;
		i < BLOCK_SIZE;
		i += 4
	)
		sum += block[i] + block[i + 1] + block[i + 2] + block[i + 3];

	return sum;
};

export const validateChecksum = (block: Uint8Array): boolean =>
	readOctal(block, USTAR_CHECKSUM_OFFSET, USTAR_CHECKSUM_SIZE) ===
	checksum(block);

export const writeChecksum = (block: Uint8Array): void => {
	// Six octal digits, a NUL and a space.
	writeOctal(
		block,
		USTAR_CHECKSUM_OFFSET,
		USTAR_CHECKSUM_SIZE - 1,
		checksum(block),
	);
	block[USTAR_CHECKSUM_OFFSET + 6] = 0;
	block[USTAR_CHECKSUM_OFFSET + 7] = CHECKSUM_SPACE;
};
