import type { FlashChoice, FlashManifest, FlashOperation, FlashStatus } from '../types'
import { compatibleStorage, downloadVerified, loadSignedManifest, sha256 } from './manifest'
import { NOR_TARGET, QdlDevice, type StorageTarget } from './qdl'
import { initializePersist } from './persist'
import type { DownloadTiming } from './manifest'

class XzDecompressor {
  private worker?: Worker
  private nextId = 1
  private pending = new Map<number, { resolve: (raw: Uint8Array) => void; reject: (error: Error) => void }>()

  private ensureWorker(): Worker | undefined {
    if (typeof Worker === 'undefined') return undefined
    if (!this.worker) {
      const worker = new Worker(new URL('./xz-worker.ts', import.meta.url), { type: 'module' })
      worker.onmessage = (event: MessageEvent<{ id: number; raw?: ArrayBuffer; error?: string }>) => {
        const entry = this.pending.get(event.data.id)
        if (!entry) return
        this.pending.delete(event.data.id)
        if (event.data.error || !event.data.raw) entry.reject(new Error(event.data.error || 'XZ decompression failed'))
        else entry.resolve(new Uint8Array(event.data.raw))
      }
      worker.onerror = (event) => {
        const error = new Error(event.message || 'XZ worker failed')
        for (const entry of this.pending.values()) entry.reject(error)
        this.pending.clear()
        this.worker = undefined
      }
      this.worker = worker
    }
    return this.worker
  }

  async decompress(compressed: ArrayBuffer, size: number, expectedSha256: string, signal?: AbortSignal): Promise<Uint8Array> {
    signal?.throwIfAborted()
    const worker = this.ensureWorker()
    if (!worker) {
      const { XzReadableStream } = await import('xz-decompress')
      const stream = new XzReadableStream(new Blob([compressed]).stream())
      const raw = new Uint8Array(await new Response(stream).arrayBuffer())
      if (raw.byteLength !== size) throw new Error('Decompressed chunk has the wrong size')
      if ((await sha256(raw)) !== expectedSha256) throw new Error('Decompressed chunk failed SHA-256 verification')
      return raw
    }
    return new Promise<Uint8Array>((resolve, reject) => {
      const id = this.nextId++
      const onAbort = () => {
        this.pending.delete(id)
        reject(signal?.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError'))
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      this.pending.set(id, {
        resolve: (raw) => {
          signal?.removeEventListener('abort', onAbort)
          resolve(raw)
        },
        reject: (error) => {
          signal?.removeEventListener('abort', onAbort)
          reject(error)
        },
      })
      worker.postMessage({ id, compressed, size, sha256: expectedSha256 }, [compressed])
    })
  }

  close() {
    this.worker?.terminate()
    this.worker = undefined
    this.pending.clear()
  }
}

export function latestManifestUrl(target: StorageTarget): string {
  return `https://dist.asius.ai/vamos/flash-${target.label.toLowerCase()}.json`
}

function errorMessage(error: unknown): string {
  if (error instanceof DOMException && error.name === 'NotFoundError') return 'No EDL device was selected. Click Retry to select it.'
  if (error instanceof Error && /claimInterface|claim interface/i.test(error.message)) {
    return 'The operating system has claimed the USB interface. Follow the USB driver instructions, then retry.'
  }
  return error instanceof Error ? error.message : String(error)
}

async function downloadChunk(
  chunk: FlashOperation,
  decompressor: XzDecompressor,
  onDownload: DownloadTiming,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  if (chunk.operation !== 'program') throw new Error('Expected a program operation')
  const compressed = await downloadVerified(chunk.url, chunk.compressed_size, chunk.compressed_sha256, onDownload, signal)
  const blobPart = compressed.byteOffset === 0 && compressed.byteLength === compressed.buffer.byteLength && compressed.buffer instanceof ArrayBuffer
    ? compressed.buffer
    : compressed.slice().buffer
  return decompressor.decompress(blobPart, chunk.size, chunk.sha256, signal)
}

// Hold at most one future block. Capture rejection immediately while USB is busy.
function prefetch(chunk: FlashOperation, decompressor: XzDecompressor, onDownload: DownloadTiming, signal?: AbortSignal) {
  return downloadChunk(chunk, decompressor, onDownload, signal).then(
    (data) => ({ data, error: undefined }),
    (error) => ({ data: undefined, error }),
  )
}

export class BrowserFlasher {
  private manifest?: FlashManifest
  private programmer?: Uint8Array
  private target?: StorageTarget
  private running = false

  constructor(private readonly onStatus: (status: FlashStatus) => void) {}

  async prepare(target: StorageTarget): Promise<void> {
    if (this.running) throw new Error('A flash is already running')
    this.manifest = undefined
    this.programmer = undefined
    this.target = target
    try {
      if (!navigator.usb) throw new Error('Use Chrome or Edge on a desktop computer with WebUSB support.')
      this.onStatus({ phase: 'release', detail: 'Preparing release...', progress: 0 })
      const localManifest = import.meta.env.DEV ? import.meta.env.VITE_FLASH_MANIFEST_URL : undefined
      const url = localManifest || latestManifestUrl(target)
      const manifest = await loadSignedManifest(url)
      if (manifest.sector_size !== target.sectorSize) throw new Error('The release does not match the selected storage type')
      const programmer = await downloadVerified(manifest.programmer.url, manifest.programmer.size, manifest.programmer.sha256)
      this.manifest = manifest
      this.programmer = programmer
      this.onStatus({ phase: 'ready', detail: 'Ready to flash', progress: 0, version: manifest.version })
    } catch (error) {
      this.onStatus({ phase: 'error', detail: 'Release unavailable', progress: 0, error: errorMessage(error) })
    }
  }

  async run(choice: FlashChoice, flashUboot = false): Promise<void> {
    if (this.running) return
    this.running = true
    const started = performance.now()
    let serial: string | undefined
    let device: QdlDevice | undefined
    let flashStarted: number | undefined
    let ticker: ReturnType<typeof setInterval> | undefined
    let lastStatus: FlashStatus
    let downloadBytes = 0, downloadSeconds = 0
    const onDownload: DownloadTiming = (bytes, seconds) => { downloadBytes += bytes; downloadSeconds += seconds }
    const manifest = this.manifest
    const update = (status: FlashStatus) => {
      lastStatus = status
      this.onStatus({
        version: manifest?.version, serial,
        elapsedSeconds: flashStarted === undefined ? undefined : (performance.now() - flashStarted) / 1000,
        writeBytesPerSecond: device?.writeBytesPerSecond,
        writeSeconds: device?.writeSeconds,
        downloadSeconds,
        downloadBytesPerSecond: downloadSeconds > 0 ? downloadBytes / downloadSeconds : undefined,
        usbConnection: flashStarted === undefined ? undefined : device?.usbConnection,
        ...status,
      })
    }
    const timings: { step: string; seconds: number; bytes?: number }[] = []
    const downloadAbort = new AbortController()
    const decompressor = new XzDecompressor()
    try {
      if (!manifest || !this.programmer || !this.target) throw new Error('The signed release is not ready')
      update({ phase: 'connect', detail: 'Select your device', progress: 0 })
      const bootRequested = flashUboot || choice === 'bootloader'
      const programmerBuffer =
        this.programmer.byteOffset === 0 && this.programmer.byteLength === this.programmer.buffer.byteLength && this.programmer.buffer instanceof ArrayBuffer
          ? this.programmer.buffer
          : new Uint8Array(this.programmer).buffer
      device = new QdlDevice(programmerBuffer, bootRequested ? NOR_TARGET : this.target)
      // Keep requestDevice inside the button's user activation.
      await device.connect(() => {
        // Exclude time in the browser's device chooser. Include programmer
        // startup, backups, downloads, writes, verification, and reset.
        flashStarted = performance.now()
        update({ phase: 'connect', detail: 'Connecting...', progress: 0 })
        ticker = setInterval(() => update(lastStatus), 500)
      })
      serial = device.serial
      timings.push({ step: 'connect', seconds: (performance.now() - started) / 1000 })
      const PROGRESS_THROTTLE_MS = 100
      if (bootRequested) {
        const {
          installUboot,
          loadBootManifest,
          loadNorBackup,
          prepareUboot,
          readNorBackup,
          saveNorBackup,
          UnsupportedBootFirmwareError,
        } = await import('./uboot')
        update({ phase: 'identify', detail: 'Backing up boot firmware...', progress: 0 })
        const [bootManifest, backup] = await Promise.all([loadBootManifest(), readNorBackup(device)])
        await saveNorBackup(serial, backup.nor, backup.sha256)
        update({ phase: 'identify', detail: 'Checking boot firmware...', progress: 0 })
        const templates = new Map<string, Promise<Uint8Array>>()
        const downloadBoot = (url: string, size: number, hash: string) => {
          const key = `${url}:${size}:${hash}`
          let pending = templates.get(key)
          if (!pending) {
            pending = downloadVerified(url, size, hash, onDownload)
            templates.set(key, pending)
          }
          return pending
        }
        let boot: Awaited<ReturnType<typeof prepareUboot>>
        try {
          boot = await prepareUboot(backup.nor, bootManifest, downloadBoot, backup.sha256)
        } catch (error) {
          if (!(error instanceof UnsupportedBootFirmwareError)) throw error
          const saved = await loadNorBackup(serial, backup.nor, bootManifest)
          if (!saved) throw error
          update({ phase: 'identify', detail: 'Recovering boot firmware from backup...', progress: 0 })
          boot = await prepareUboot(backup.nor, bootManifest, downloadBoot, backup.sha256, saved)
        }
        const bootStart = performance.now()
        const detail = boot.bytes ? 'Installing boot firmware...' : 'Verifying boot firmware...'
        update({ phase: 'flash', detail, progress: 0 })
        let lastBootUpdate = performance.now()
        await installUboot(device, boot, (written) => {
          const now = performance.now()
          if (written >= boot.bytes || now - lastBootUpdate >= PROGRESS_THROTTLE_MS) {
            lastBootUpdate = now
            update({ phase: 'flash', detail, progress: boot.bytes ? written / boot.bytes : 1 })
          }
        })
        timings.push({ step: 'uboot', seconds: (performance.now() - bootStart) / 1000, bytes: boot.bytes })
        if (choice !== 'bootloader') await device.selectStorage(this.target)
      }
      if (choice !== 'bootloader') {
        update({ phase: 'identify', detail: 'Checking storage...', progress: 0 })
        const storage = await device.getStorageInfo()
        if (!compatibleStorage(storage, manifest.base.image.size, manifest.sector_size)) throw new Error('The UFS storage does not fit this image. UFS was left unchanged.')
      }
      if (choice !== 'bootloader' && (await initializePersist(device, manifest.sector_size, manifest.persist))) {
        await device.erase(manifest.persist.offset, manifest.persist.size)
      }
      const operations = choice === 'bootloader' ? [] : manifest.base.operations
      const bytesTotal = operations.reduce((sum, op) => sum + (op.operation === 'program' ? op.size : 0), 0)
      // Downloads, writes, and verification alternate for each block. Show the
      // overall installation instead of flashing between these brief operations.
      let lastProgressUpdate = -Infinity
      const updateProgress = (written: number, force = false) => {
        const now = performance.now()
        if (!force && written < bytesTotal && now - lastProgressUpdate < PROGRESS_THROTTLE_MS) return
        lastProgressUpdate = now
        update({ phase: 'flash', detail: 'Installing software...', progress: bytesTotal ? written / bytesTotal : 0 })
      }
      const programIndexes = operations.flatMap((op, index) => (op.operation === 'program' ? [index] : []))
      let programIndex = 0
      let pending = programIndexes.length ? prefetch(operations[programIndexes[0]], decompressor, onDownload, downloadAbort.signal) : undefined
      let writtenTotal = 0
      for (const operation of operations) {
        const stepStart = performance.now()
        if (operation.operation === 'erase') {
          updateProgress(writtenTotal, true)
          await device.erase(operation.offset, operation.size)
          timings.push({ step: 'erase', seconds: (performance.now() - stepStart) / 1000 })
          continue
        }
        updateProgress(writtenTotal, true)
        const result = await pending
        if (!result?.data) throw result?.error || new Error('Missing image block')
        const nextIndex = programIndexes[++programIndex]
        pending = nextIndex === undefined ? undefined : prefetch(operations[nextIndex], decompressor, onDownload, downloadAbort.signal)
        const writeStart = performance.now()
        timings.push({ step: 'download_wait', seconds: (writeStart - stepStart) / 1000, bytes: operation.compressed_size })
        await device.program(operation.offset, result.data, (bytes) => updateProgress(writtenTotal + bytes))
        timings.push({ step: 'write', seconds: (performance.now() - writeStart) / 1000, bytes: operation.size })
        updateProgress(writtenTotal + operation.size, true)
        const verifyStart = performance.now()
        await device.verify(operation.offset, operation.size, operation.sha256)
        timings.push({ step: 'verify', seconds: (performance.now() - verifyStart) / 1000, bytes: operation.size })
        writtenTotal += operation.size
      }
      update({ phase: 'reboot', detail: 'Finalizing...', progress: 1 })
      await device.reset()
      console.info('Flash timing', JSON.stringify({ seconds: (performance.now() - started) / 1000, flashSeconds: flashStarted === undefined ? undefined : (performance.now() - flashStarted) / 1000, bytes: bytesTotal, timings }))
      update({ phase: 'done', detail: 'Your device was flashed successfully!', progress: 1 })
    } catch (error) {
      console.error(error)
      update({ phase: 'error', detail: 'Flashing stopped', progress: 0, error: errorMessage(error) })
    } finally {
      downloadAbort.abort()
      decompressor.close()
      clearInterval(ticker)
      await device?.close()
      this.running = false
    }
  }
}
