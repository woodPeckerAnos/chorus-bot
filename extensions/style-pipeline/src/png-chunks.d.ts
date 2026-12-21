/**
 * png-chunks-extract / png-chunk-text 极简类型声明（原社区包未自带 .d.ts）。
 */
declare module "png-chunks-extract" {
  export interface PngChunk {
    name: string;
    data: Uint8Array;
  }

  export default function extractChunks(input: Uint8Array | Buffer): PngChunk[];
}

declare module "png-chunk-text" {
  export interface DecodedPngTextChunk {
    keyword: string;
    text: string;
  }

  export interface EncodedPngTextChunk {
    name: "tEXt";
    data: Uint8Array;
  }

  export function decode(
    input: Uint8Array | Buffer | { name?: string; data: Uint8Array },
  ): DecodedPngTextChunk;

  export function encode(keyword: string, text: string): EncodedPngTextChunk;

  const pngChunkText: {
    decode: typeof decode;
    encode: typeof encode;
  };
  export default pngChunkText;
}
