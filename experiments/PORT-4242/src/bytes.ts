/** Byte helpers that use the fastest primitive the runtime has. */

interface NativeBuffer {
  from(text: string, encoding: "base64"): Uint8Array
  compare(a: Uint8Array, b: Uint8Array): number
}
const native = (globalThis as { Buffer?: NativeBuffer }).Buffer

export function decodeBase64(text: string): Uint8Array {
  if (native) return native.from(text, "base64")
  const binary = atob(text)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
  return bytes
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false
  if (native) return native.compare(a, b) === 0
  for (let i = 0; i < a.byteLength; i += 1) if (a[i] !== b[i]) return false
  return true
}

export class FrameTooLarge extends Error {}

/** Newline framing over arbitrary chunk boundaries. */
export class LineSplitter {
  private parts: Uint8Array[] = []
  private held = 0
  private readonly decoder = new TextDecoder()
  private readonly maxFrameBytes: number

  constructor(maxFrameBytes = 16 * 1024 * 1024) {
    this.maxFrameBytes = maxFrameBytes
  }

  push(chunk: Uint8Array, onLine: (line: string) => void): void {
    let start = 0
    for (;;) {
      const end = chunk.indexOf(10, start)
      const piece = chunk.subarray(start, end === -1 ? chunk.byteLength : end)
      if (this.held + piece.byteLength > this.maxFrameBytes) throw new FrameTooLarge()
      if (end === -1) {
        if (piece.byteLength > 0) {
          this.parts.push(piece)
          this.held += piece.byteLength
        }
        return
      }
      const line = this.join(piece)
      if (line.length > 0) onLine(line)
      start = end + 1
    }
  }

  private join(last: Uint8Array): string {
    if (this.parts.length === 0) return this.decoder.decode(last)
    let text = ""
    for (const part of this.parts) text += this.decoder.decode(part, { stream: true })
    text += this.decoder.decode(last)
    this.parts = []
    this.held = 0
    return text
  }
}
