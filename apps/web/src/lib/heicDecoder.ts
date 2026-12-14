// LGPL-3.0 heic-to is removed in n8gnull.
export interface HeicDecoderModule {
  readonly heicTo: (input: {
    readonly blob: Blob;
    readonly type: "bitmap";
  }) => Promise<ImageBitmap>;
}

export function loadHeicDecoder(): Promise<HeicDecoderModule> {
  return Promise.reject(new Error("HEIC decoding is unavailable in this build."));
}
