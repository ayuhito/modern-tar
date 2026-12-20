// Reject objects that claim one size but produce more bytes.
export const checkChunk = (chunk: Uint8Array) => {
	if (!ArrayBuffer.isView(chunk) || chunk[Symbol.toStringTag] !== "Uint8Array")
		throw new TypeError("Expected a Uint8Array body chunk");
};

// Native BufferSource consumers require fixed ArrayBuffer views.
export const fixedChunk = (chunk: Uint8Array): Uint8Array<ArrayBuffer> => {
	const buffer = chunk.buffer;
	return buffer instanceof ArrayBuffer &&
		!("resizable" in buffer && buffer.resizable)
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

export const readChunks = async (
	stream: ReadableStream<Uint8Array>,
	consume: (chunk: Uint8Array) => void,
) => {
	const reader = stream.getReader();

	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) return;
			consume(value);
		}
	} catch (error) {
		// A tee can wait for its other branch indefinitely. Preserve the original error.
		void reader.cancel(error).catch(() => {});
		throw error;
	} finally {
		reader.releaseLock();
	}
};
