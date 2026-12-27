import type { EmbeddingClient } from '@localpilot/llm';

/** Bag-of-words hashing: texts that share words get similar vectors. Deterministic and offline. */
export class HashEmbedder implements EmbeddingClient {
  calls = 0;
  inputs = 0;
  fail = false;
  embed(_model: string, inputs: readonly string[]): Promise<number[][]> {
    this.calls++;
    this.inputs += inputs.length;
    if (this.fail) return Promise.reject(new Error('model "x" not found'));
    return Promise.resolve(
      inputs.map((text) => {
        const v = new Array<number>(64).fill(0);
        for (const w of text.toLowerCase().match(/[a-z]{3,}/g) ?? []) {
          let h = 0;
          for (const ch of w) h = (h * 31 + ch.charCodeAt(0)) % 64;
          v[h] = (v[h] ?? 0) + 1;
        }
        return v;
      }),
    );
  }
}
