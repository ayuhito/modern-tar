// Reject objects that claim one size but produce more bytes.
export const checkChunk = (chunk: Uint8Array) => {
	if (!ArrayBuffer.isView(chunk) || chunk[Symbol.toStringTag] !== "Uint8Array")
		throw new TypeError("Expected a Uint8Array body chunk");
};

// Native BufferSource consumers require fixed ArrayBuffer views.
export const fixedChunk = (chunk: Uint8Array): Uint8Array<ArrayBuffer> => {
	const buffer = chunk.buffer;
	return buffer instanceof ArrayBuffer && !Reflect.get(buffer, "resizable")
		? (chunk as Uint8Array<ArrayBuffer>)
		: new Uint8Array(chunk);
};

export const concatChunks = (chunks: Uint8Array[], length: number) => {
	const result = new Uint8Array(length);
	let offset = 0;

	for (const chunk of chunks) {
		result.set(chunk, offset);
		offset += chunk.length;
	}

	return result;
};

export const streamToBuffer = async (
	stream: ReadableStream<Uint8Array>,
): Promise<Uint8Array<ArrayBuffer>> => {
	const chunks: Uint8Array[] = [];
	const reader = stream.getReader();
	let totalLength = 0;

	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;

			chunks.push(value);
			totalLength += value.length;
		}

		return concatChunks(chunks, totalLength);
	} finally {
		reader.releaseLock();
	}
};

export const drain = (stream: ReadableStream<Uint8Array>): Promise<void> =>
	stream.pipeTo(new WritableStream());
