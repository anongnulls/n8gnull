/** n8gnull removes voice/speech transcription; always reports unsupported. */
export function isSpeechPlatformSupported(
  _platform: string,
  _architecture: string,
  _libc?: string,
): boolean {
  return false;
}
