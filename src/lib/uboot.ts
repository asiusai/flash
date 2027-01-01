import { LZMA } from 'lzma/src/lzma-d.js'
import { downloadVerified, loadSignedBytes, sha256 } from './manifest'
import { crc32 } from './persist'
import { type QdlDevice, NOR_TARGET } from './qdl'

const NOR_SIZE = 32 * 1024 * 1024
const SECTOR = 4096
const textDecoder = new TextDecoder()
const utf16Decoder = new TextDecoder('utf-16le')
const PARTITIONS = new Set(['XBL', 'XBL_CONFIG', 'AOP', 'TZ', 'DEVCFG', 'HYP', 'QUP', 'TZAPPS', 'CPUCP', 'SHRM', 'PLAT'])
type Range = { offset: number; size: number }
type Input = Range & { name: string; sha256: string }
type Decoded = Range & { name: string; source: string; output_size: number; sha256: string }
type Copy = Range & { source: string; target: number; xor: number }
type Edit = { offset: number; before: string; after: string }
// DEVCFG edits turn off the hypervisor's memory clear and reset, which repeats the firmware on every supply cycle.
type Devcfg = Range & { edits: Edit[]; result_sha256: string }
type Write = { offset: number; payload: Uint8Array }
export type BootVariant = {
  label: string
  reads: Input[]
  decode: Decoded[]
  copies: Copy[]
  xbl: Range
  devcfg: Devcfg
  template: { url: string; size: number; sha256: string }
  result_sha256: string
}
export type BootManifest = { manifest_version: 2; product: 'asius-v0'; nor_size: number; core_sha256: string; variants: BootVariant[] }

function requireValid(value: unknown, message: string): asserts value {
  if (!value) throw new Error(`U-Boot: ${message}`)
}
function range(value: Range, limit: number) {
  requireValid(Number.isSafeInteger(value.offset) && value.offset >= 0 && Number.isSafeInteger(value.size) && value.size > 0 && value.offset + value.size <= limit, 'invalid firmware range')
}
function hash(value: string) {
  requireValid(typeof value === 'string' && /^[a-f0-9]{64}$/.test(value), 'invalid firmware hash')
}
export function parseBootManifest(bytes: Uint8Array): BootManifest {
  const value = JSON.parse(textDecoder.decode(bytes)) as BootManifest
  requireValid(value?.manifest_version === 2 && value.product === 'asius-v0' && value.nor_size === NOR_SIZE, 'unsupported firmware manifest')
  hash(value.core_sha256)
  requireValid(Array.isArray(value.variants) && value.variants.length > 0 && value.variants.length <= 16, 'invalid firmware variants')
  for (const variant of value.variants) {
    range(variant.xbl, NOR_SIZE)
    requireValid(variant.xbl.size === 6 * 1024 * 1024 && variant.xbl.offset % SECTOR === 0, 'invalid XBL geometry')
    range({ offset: 0, size: variant.template.size }, variant.xbl.size)
    requireValid(variant.template.size % SECTOR === 0 && new URL(variant.template.url).protocol === 'https:', 'invalid template')
    hash(variant.template.sha256)
    hash(variant.result_sha256)
    requireValid(Array.isArray(variant.reads) && variant.reads.length === PARTITIONS.size, 'missing boot-chain checks')
    const sources = new Map<string, number>()
    for (const input of variant.reads) {
      range(input, NOR_SIZE)
      hash(input.sha256)
      requireValid(PARTITIONS.has(input.name) && !sources.has(input.name), 'unsupported or duplicate firmware input')
      sources.set(input.name, input.size)
    }
    requireValid(Array.isArray(variant.decode) && variant.decode.length <= 1, 'invalid compressed firmware')
    for (const decoded of variant.decode) {
      requireValid(sources.has(decoded.source) && !sources.has(decoded.name), 'invalid decompression source')
      range(decoded, sources.get(decoded.source)!)
      range({ offset: 0, size: decoded.output_size }, 32 * 1024 * 1024)
      hash(decoded.sha256)
      sources.set(decoded.name, decoded.output_size)
    }
    const devcfg = variant.devcfg
    const stock = variant.reads.find((input) => input.name === 'DEVCFG')!
    hash(devcfg?.result_sha256)
    requireValid(devcfg.offset === stock.offset && devcfg.size === stock.size && devcfg.offset % SECTOR === 0 && devcfg.result_sha256 !== stock.sha256, 'invalid DEVCFG change')
    requireValid(Array.isArray(devcfg.edits) && devcfg.edits.length > 0 && devcfg.edits.length <= 4, 'invalid DEVCFG edits')
    const changed: Range[] = []
    for (const edit of devcfg.edits) {
      requireValid([edit.before, edit.after].every((value) => typeof value === 'string' && /^(?:[a-f0-9]{2}){1,64}$/.test(value)) && edit.before.length === edit.after.length, 'invalid DEVCFG edit')
      const size = edit.after.length / 2
      range({ offset: edit.offset, size }, devcfg.size)
      requireValid(
        changed.every((r) => edit.offset >= r.offset + r.size || edit.offset + size <= r.offset),
        'overlapping DEVCFG edits',
      )
      changed.push({ offset: edit.offset, size })
    }
    requireValid(Array.isArray(variant.copies) && variant.copies.length > 0 && variant.copies.length < 64, 'invalid firmware copies')
    const destinations: Range[] = []
    for (const copy of variant.copies) {
      requireValid(sources.has(copy.source) && [0, 0x5a].includes(copy.xor), 'invalid firmware copy source')
      range(copy, sources.get(copy.source)!)
      range({ offset: copy.target, size: copy.size }, variant.template.size)
      requireValid(
        destinations.every((r) => copy.target >= r.offset + r.size || copy.target + copy.size <= r.offset),
        'overlapping firmware copies',
      )
      destinations.push({ offset: copy.target, size: copy.size })
    }
  }
  return value
}

export async function loadBootManifest(): Promise<BootManifest> {
  const url = (import.meta.env.DEV && import.meta.env.VITE_BOOTLOADER_MANIFEST_URL) || 'https://dist.asius.ai/bootloader/uboot.json'
  return parseBootManifest(await loadSignedBytes(url))
}

function norPartitions(nor: Uint8Array): Map<string, Range> {
  requireValid(nor.length === NOR_SIZE, 'incomplete NOR backup')
  const header = nor.slice(SECTOR, 2 * SECTOR)
  requireValid(textDecoder.decode(header.subarray(0, 8)) === 'EFI PART', 'invalid NOR GPT')
  const view = new DataView(header.buffer)
  const size = view.getUint32(12, true)
  const checksum = view.getUint32(16, true)
  view.setUint32(16, 0, true)
  requireValid(size >= 92 && size <= SECTOR && crc32(header.subarray(0, size)) === checksum, 'NOR GPT checksum mismatch')
  const lba = Number(view.getBigUint64(72, true))
  const count = view.getUint32(80, true)
  requireValid(lba === 2 && count > 0 && count <= 128 && view.getUint32(84, true) === 128, 'unsupported NOR GPT')
  const entries = nor.subarray(lba * SECTOR, lba * SECTOR + count * 128)
  requireValid(crc32(entries) === view.getUint32(88, true), 'NOR partition checksum mismatch')
  const result = new Map<string, Range>()
  for (let i = 0; i < count; i++) {
    const entry = entries.subarray(i * 128, (i + 1) * 128)
    if (entry.subarray(0, 16).every((byte) => byte === 0)) continue
    const part = new DataView(entry.buffer, entry.byteOffset, entry.byteLength)
    const first = Number(part.getBigUint64(32, true))
    const last = Number(part.getBigUint64(40, true))
    const name = utf16Decoder.decode(entry.subarray(56)).replace(/\0+$/, '')
    requireValid(!result.has(name) && first >= 6 && last >= first && last < NOR_SIZE / SECTOR - 5, 'invalid NOR partition')
    result.set(name, { offset: first * SECTOR, size: (last - first + 1) * SECTOR })
  }
  return result
}

async function decompress(bytes: Uint8Array, expected: number): Promise<Uint8Array> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  requireValid(bytes.length >= 13 && view.getUint32(1, true) <= 32 * 1024 * 1024 && Number(view.getBigUint64(5, true)) === expected, 'invalid LZMA size')
  return new Promise((resolve, reject) =>
    LZMA.decompress(bytes, (result, error) => {
      if (error || typeof result === 'string' || !result || result.length !== expected) reject(error || new Error('Invalid decompressed firmware'))
      else resolve(Uint8Array.from(result))
    }),
  )
}

const bytes = (hex: string) => Uint8Array.from(hex.match(/../g)!, (pair) => parseInt(pair, 16))

// An interrupted installation can leave some edits written, so each range holds its bytes from before or after.
async function changedDevcfg(nor: Uint8Array, devcfg: Devcfg): Promise<Uint8Array> {
  const result = nor.slice(devcfg.offset, devcfg.offset + devcfg.size)
  for (const edit of devcfg.edits) {
    const before = bytes(edit.before)
    const after = bytes(edit.after)
    requireValid(
      before.every((byte, i) => result[edit.offset + i] === byte) || after.every((byte, i) => result[edit.offset + i] === byte),
      'DEVCFG differs from the validated image',
    )
    result.set(after, edit.offset)
  }
  requireValid((await sha256(result)) === devcfg.result_sha256, 'generated DEVCFG differs from the validated image')
  return result
}

// One write for each run of sectors that differs.
function sectorWrites(offset: number, current: Uint8Array, target: Uint8Array): Write[] {
  const writes: Range[] = []
  for (let start = 0; start < target.length; start += SECTOR) {
    if (target.subarray(start, start + SECTOR).every((byte, i) => current[start + i] === byte)) continue
    const last = writes.at(-1)
    if (last && last.offset + last.size === start) last.size += SECTOR
    else writes.push({ offset: start, size: SECTOR })
  }
  return writes.map((r) => ({ offset: offset + r.offset, payload: target.slice(r.offset, r.offset + r.size) }))
}

export type PreparedBoot = { writes: Write[]; bytes: number; norSha256: string }

export class UnsupportedBootFirmwareError extends Error {
  constructor() {
    super('This boot firmware revision is not supported. Nothing was written.')
  }
}

function rangesEqual(a: Uint8Array, b: Uint8Array, start: number, end: number): boolean {
  let i = start
  if ((a.byteOffset + i) % 4 === 0 && (b.byteOffset + i) % 4 === 0) {
    const words = Math.floor((end - i) / 4)
    if (words > 0) {
      const wa = new Uint32Array(a.buffer, a.byteOffset + i, words)
      const wb = new Uint32Array(b.buffer, b.byteOffset + i, words)
      for (let w = 0; w < words; w++) {
        if (wa[w] !== wb[w]) return false
      }
      i += words * 4
    }
  }
  for (; i < end; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

async function matchVariantNonXbl(
  nor: Uint8Array,
  parts: Map<string, Range>,
  variant: BootVariant,
  rangeHash: (offset: number, size: number) => Promise<string>,
): Promise<{ xbl: Range; sources: Map<string, Uint8Array>; devcfg: Uint8Array } | undefined> {
  const xbl = parts.get('XBL')
  if (!xbl || xbl.offset !== variant.xbl.offset || xbl.size !== variant.xbl.size) return undefined
  const sources = new Map<string, Uint8Array>()
  let devcfg: Uint8Array | undefined
  for (const input of variant.reads) {
    const part = parts.get(input.name)
    if (!part || part.offset !== input.offset || (input.name !== 'XBL' ? part.size !== input.size : input.size > part.size)) {
      return undefined
    }
    const data = nor.subarray(input.offset, input.offset + input.size)
    // A current XBL or DEVCFG is accepted after every other boot partition matches.
    if (input.name === 'DEVCFG') {
      try {
        devcfg = await changedDevcfg(nor, variant.devcfg)
      } catch {
        return undefined
      }
    } else if (input.name !== 'XBL' && (await rangeHash(input.offset, input.size)) !== input.sha256) {
      return undefined
    }
    sources.set(input.name, data)
  }
  return { xbl, sources, devcfg: devcfg! }
}

async function backupMatchesNorOutsideXbl(current: Uint8Array, backup: Uint8Array, variant: BootVariant): Promise<boolean> {
  if (current.length !== NOR_SIZE || backup.length !== NOR_SIZE) return false
  const skipped: Range[] = [variant.xbl]
  if (!rangesEqual(current, backup, variant.devcfg.offset, variant.devcfg.offset + variant.devcfg.size)) {
    try {
      await changedDevcfg(backup, variant.devcfg)
    } catch {
      return false
    }
    skipped.push(variant.devcfg)
  }
  skipped.sort((a, b) => a.offset - b.offset)
  let cursor = 0
  for (const range of skipped) {
    if (range.offset > cursor && !rangesEqual(current, backup, cursor, range.offset)) return false
    cursor = Math.max(cursor, range.offset + range.size)
  }
  return cursor >= NOR_SIZE || rangesEqual(current, backup, cursor, NOR_SIZE)
}

async function buildXblPayload(
  sourceNor: Uint8Array,
  variant: BootVariant,
  template: Uint8Array,
  sourceXblHash?: string,
): Promise<Uint8Array | undefined> {
  const payload = new Uint8Array(template)
  const xblRead = variant.reads.find((r) => r.name === 'XBL')!
  const xblDigest = sourceXblHash ?? (await sha256(sourceNor.subarray(xblRead.offset, xblRead.offset + xblRead.size)))
  if (xblDigest === xblRead.sha256) {
    const sources = new Map<string, Uint8Array>()
    for (const input of variant.reads) sources.set(input.name, sourceNor.subarray(input.offset, input.offset + input.size))
    for (const decoded of variant.decode) {
      const source = sources.get(decoded.source)!
      const data = await decompress(source.subarray(decoded.offset, decoded.offset + decoded.size), decoded.output_size)
      requireValid((await sha256(data)) === decoded.sha256, 'decompressed firmware hash mismatch')
      sources.set(decoded.name, data)
    }
    for (const copy of variant.copies) {
      const source = sources.get(copy.source)!
      for (let i = 0; i < copy.size; i++) payload[copy.target + i] = source[copy.offset + i] ^ copy.xor
    }
    requireValid((await sha256(payload)) === variant.result_sha256, 'generated firmware differs from the validated image')
    return payload
  }
  // Another U-Boot build, or an interrupted installation: the device firmware
  // ranges can already be in place. The signed result hash decides.
  const existing = sourceNor.subarray(variant.xbl.offset, variant.xbl.offset + variant.template.size)
  for (const copy of variant.copies) payload.set(existing.subarray(copy.target, copy.target + copy.size), copy.target)
  return (await sha256(payload)) === variant.result_sha256 ? payload : undefined
}

export async function prepareUboot(
  nor: Uint8Array,
  manifest: BootManifest,
  download = downloadVerified,
  norDigest?: string,
  backup?: Uint8Array,
): Promise<PreparedBoot> {
  const parts = norPartitions(nor)
  const hashCache = new Map<string, string>()
  const rangeHash = async (offset: number, size: number) => {
    const key = `${offset}:${size}`
    let digest = hashCache.get(key)
    if (!digest) {
      digest = await sha256(nor.subarray(offset, offset + size))
      hashCache.set(key, digest)
    }
    return digest
  }
  for (const variant of manifest.variants) {
    const matched = await matchVariantNonXbl(nor, parts, variant, rangeHash)
    if (!matched) continue
    const { xbl, sources, devcfg } = matched
    const writes: Write[] = []
    if ((await rangeHash(xbl.offset, variant.template.size)) !== variant.result_sha256) {
      const template = await download(variant.template.url, variant.template.size, variant.template.sha256)
      for (const copy of variant.copies) {
        requireValid(
          template.subarray(copy.target, copy.target + copy.size).every((byte) => byte === 0),
          'template contains device firmware',
        )
      }
      const xblRead = variant.reads.find((r) => r.name === 'XBL')!
      let payload = await buildXblPayload(nor, variant, template, await rangeHash(xblRead.offset, xblRead.size))
      let xblSource = nor
      if (!payload && backup && (await backupMatchesNorOutsideXbl(nor, backup, variant))) {
        payload = await buildXblPayload(backup, variant, template)
        xblSource = backup
      }
      if (!payload) continue
      // Match the CLI: program the complete XBL, including its original tail.
      // This preserves board data even when the programmer rounds erase blocks.
      const complete = xblSource.slice(xbl.offset, xbl.offset + xbl.size)
      complete.set(payload)
      writes.push({ offset: xbl.offset, payload: complete })
    }
    writes.push(...sectorWrites(variant.devcfg.offset, sources.get('DEVCFG')!, devcfg))
    if (!writes.length) return { writes, bytes: 0, norSha256: norDigest ?? (await sha256(nor)) }
    const expectedNor = nor.slice()
    for (const write of writes) expectedNor.set(write.payload, write.offset)
    return { writes, bytes: writes.reduce((total, write) => total + write.payload.length, 0), norSha256: await sha256(expectedNor) }
  }
  throw new UnsupportedBootFirmwareError()
}

const BACKUP_DB_NAME = 'asius-flash-backups'
const BACKUP_STORE_NAME = 'nor'

function backupKeyPrefix(serial: string): string {
  return `asius-${serial.replace(/[^a-zA-Z0-9-]/g, '_')}-nor-`
}

function openBackupDb(): Promise<IDBDatabase> {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(BACKUP_DB_NAME, 1)
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(BACKUP_STORE_NAME)) {
        request.result.createObjectStore(BACKUP_STORE_NAME)
      }
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

export async function saveNorBackup(serial: string, nor: Uint8Array, precomputedDigest?: string): Promise<void> {
  const digest = precomputedDigest ?? (await sha256(nor))
  const name = `${backupKeyPrefix(serial)}${digest.slice(0, 16)}.bin`
  const database = await openBackupDb()
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = database.transaction(BACKUP_STORE_NAME, 'readwrite')
      tx.objectStore(BACKUP_STORE_NAME).put(nor, name)
      tx.oncomplete = () => resolve()
      tx.onerror = tx.onabort = () => reject(tx.error || new Error('Cannot save NOR backup'))
    })
    const saved = await new Promise<Uint8Array>((resolve, reject) => {
      const request = database.transaction(BACKUP_STORE_NAME).objectStore(BACKUP_STORE_NAME).get(name)
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    requireValid((await sha256(saved)) === digest, 'saved NOR backup verification failed')
  } finally {
    database.close()
  }
}

export async function loadNorBackup(serial: string, nor: Uint8Array, manifest: BootManifest): Promise<Uint8Array | undefined> {
  if (typeof indexedDB === 'undefined') return undefined
  let parts: Map<string, Range>
  try {
    parts = norPartitions(nor)
  } catch {
    return undefined
  }
  const hashCache = new Map<string, string>()
  const rangeHash = async (offset: number, size: number) => {
    const key = `${offset}:${size}`
    let digest = hashCache.get(key)
    if (!digest) {
      digest = await sha256(nor.subarray(offset, offset + size))
      hashCache.set(key, digest)
    }
    return digest
  }
  const variants: BootVariant[] = []
  for (const variant of manifest.variants) {
    if (await matchVariantNonXbl(nor, parts, variant, rangeHash)) variants.push(variant)
  }
  if (!variants.length) return undefined

  const database = await openBackupDb()
  try {
    const keys = await new Promise<IDBValidKey[]>((resolve, reject) => {
      const request = database.transaction(BACKUP_STORE_NAME).objectStore(BACKUP_STORE_NAME).getAllKeys()
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    const prefix = serial && serial !== 'unknown' ? backupKeyPrefix(serial) : undefined
    const ordered = [
      ...(prefix ? keys.filter((key) => typeof key === 'string' && key.startsWith(prefix)) : []),
      ...keys.filter((key) => !(prefix && typeof key === 'string' && key.startsWith(prefix))),
    ]
    let fallback: Uint8Array | undefined
    for (const key of ordered) {
      const candidate = await new Promise<unknown>((resolve, reject) => {
        const request = database.transaction(BACKUP_STORE_NAME).objectStore(BACKUP_STORE_NAME).get(key)
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
      })
      const saved =
        candidate instanceof Uint8Array
          ? candidate
          : ArrayBuffer.isView(candidate)
            ? new Uint8Array(candidate.buffer, candidate.byteOffset, candidate.byteLength)
            : candidate instanceof ArrayBuffer
              ? new Uint8Array(candidate)
              : undefined
      if (!saved || saved.length !== NOR_SIZE) continue
      for (const variant of variants) {
        if (!(await backupMatchesNorOutsideXbl(nor, saved, variant))) continue
        const xblRead = variant.reads.find((r) => r.name === 'XBL')!
        if ((await sha256(saved.subarray(xblRead.offset, xblRead.offset + xblRead.size))) === xblRead.sha256) {
          return saved
        }
        if ((await sha256(saved.subarray(variant.xbl.offset, variant.xbl.offset + variant.template.size))) === variant.result_sha256) {
          return saved
        }
        if (!fallback && !rangesEqual(nor, saved, variant.xbl.offset, variant.xbl.offset + variant.xbl.size)) {
          fallback = saved
        }
      }
    }
    return fallback
  } finally {
    database.close()
  }
}

export type NorBackup = { nor: Uint8Array; sha256: string }

export async function readNorBackup(device: QdlDevice): Promise<NorBackup> {
  if (device.storageLabel !== NOR_TARGET.label) await device.selectStorage(NOR_TARGET)
  const info = await device.getStorageInfo()
  requireValid(info.total_blocks * info.block_size === NOR_SIZE, 'unsupported NOR size')
  const nor = new Uint8Array(NOR_SIZE)
  for (let offset = 0; offset < NOR_SIZE; offset += 1024 * 1024) nor.set(await device.read(offset, 1024 * 1024), offset)
  const digest = await sha256(nor)
  await device.verify(0, NOR_SIZE, digest)
  return { nor, sha256: digest }
}

export async function installUboot(device: QdlDevice, prepared: PreparedBoot, onProgress: (written: number) => void): Promise<void> {
  if (device.storageLabel !== NOR_TARGET.label) await device.selectStorage(NOR_TARGET)
  let done = 0
  for (const write of prepared.writes) {
    await device.program(write.offset, write.payload, (written) => onProgress(done + written))
    await device.verify(write.offset, write.payload.length, await sha256(write.payload))
    done += write.payload.length
  }
  await device.verify(0, NOR_SIZE, prepared.norSha256)
}
