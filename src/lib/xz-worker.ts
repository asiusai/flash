import { XzReadableStream } from 'xz-decompress'
import { sha256 } from './manifest'

type Request = { id: number; compressed: ArrayBuffer; size: number; sha256: string }

self.onmessage = async (event: MessageEvent<Request>) => {
  const { id, compressed, size, sha256: expectedSha256 } = event.data
  try {
    const stream = new XzReadableStream(new Blob([compressed]).stream())
    const raw = new Uint8Array(await new Response(stream).arrayBuffer())
    if (raw.byteLength !== size) throw new Error('Decompressed chunk has the wrong size')
    if ((await sha256(raw)) !== expectedSha256) throw new Error('Decompressed chunk failed SHA-256 verification')
    self.postMessage({ id, raw: raw.buffer }, { transfer: [raw.buffer] })
  } catch (error) {
    self.postMessage({ id, error: error instanceof Error ? error.message : String(error) })
  }
}
