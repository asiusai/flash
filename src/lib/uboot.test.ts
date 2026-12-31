import { readFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { describe, expect, test } from 'vitest'
import { sha256 } from './manifest'
import { crc32 } from './persist'
import { type BootManifest, parseBootManifest, prepareUboot } from './uboot'

const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value))
async function fixture() {
  const nor = new Uint8Array(32 * 1024 * 1024)
  const names = ['XBL', 'XBL_CONFIG', 'AOP', 'TZ', 'DEVCFG', 'HYP', 'QUP', 'TZAPPS', 'CPUCP', 'SHRM', 'PLAT']
  const reads = []
  for (const [index, name] of names.entries()) {
    const start = index === 0 ? 256 : 1792 + index
    const size = index === 0 ? 1536 : 1
    const entry = new DataView(nor.buffer, 8192 + index * 128, 128)
    entry.setUint8(0, 1)
    entry.setBigUint64(32, BigInt(start), true)
    entry.setBigUint64(40, BigInt(start + size - 1), true)
    Array.from(name).forEach((char, i) => entry.setUint16(56 + i * 2, char.charCodeAt(0), true))
    nor.fill(index + 1, start * 4096, (start + 1) * 4096)
    reads.push({ name, offset: start * 4096, size: 4096, sha256: await sha256(nor.subarray(start * 4096, (start + 1) * 4096)) })
  }
  const header = new DataView(nor.buffer, 4096, 4096)
  nor.set(new TextEncoder().encode('EFI PART'), 4096)
  header.setUint32(12, 92, true)
  header.setBigUint64(72, 2n, true)
  header.setUint32(80, 128, true)
  header.setUint32(84, 128, true)
  header.setUint32(88, crc32(nor.subarray(8192, 8192 + 128 * 128)), true)
  header.setUint32(16, crc32(nor.subarray(4096, 4096 + 92)), true)
  const template = new Uint8Array(4096)
  template[0] = 42
  const expected = template.slice()
  expected.fill(1, 64, 80)
  const stock = reads.find((read) => read.name === 'DEVCFG')!
  const devcfg = nor.slice(stock.offset, stock.offset + 4096)
  const hex = (bytes: Uint8Array) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
  const edits = [
    { offset: 8, before: hex(devcfg.subarray(8, 10)), after: '0000' },
    { offset: 100, before: hex(devcfg.subarray(100, 101)), after: 'ff' },
  ]
  devcfg.fill(0, 8, 10)
  devcfg[100] = 0xff
  const manifest: BootManifest = {
    manifest_version: 2,
    product: 'asius-v0',
    nor_size: nor.length,
    core_sha256: 'a'.repeat(64),
    variants: [
      {
        label: 'test',
        reads,
        decode: [],
        xbl: { offset: 256 * 4096, size: 6 * 1024 * 1024 },
        devcfg: { offset: stock.offset, size: 4096, edits, result_sha256: await sha256(devcfg) },
        template: { url: 'https://example.test/uboot.bin', size: template.length, sha256: await sha256(template) },
        result_sha256: await sha256(expected),
        copies: [{ source: 'XBL', offset: 100, size: 16, target: 64, xor: 0 }],
      },
    ],
  }
  return { nor, manifest, template, expected }
}

const install = (nor: Uint8Array, writes: { offset: number; payload: Uint8Array }[]) => writes.forEach((write) => nor.set(write.payload, write.offset))
const noDownload = async () => {
  throw new Error('must not download')
}

test('reconstructs verified firmware and leaves original NOR unchanged', async () => {
  const { nor, manifest, template, expected } = await fixture()
  const before = await sha256(nor)
  const { xbl, devcfg } = manifest.variants[0]
  const result = await prepareUboot(nor, parseBootManifest(encode(manifest)), async () => template)
  expect(result.writes.map((write) => [write.offset, write.payload.length])).toEqual([[xbl.offset, xbl.size], [devcfg.offset, 4096]])
  expect(result.bytes).toBe(xbl.size + 4096)
  const payload = result.writes[0].payload
  expect(payload.subarray(0, expected.length)).toEqual(expected)
  expect(await sha256(payload.subarray(expected.length))).toBe(await sha256(nor.subarray(xbl.offset + expected.length, xbl.offset + xbl.size)))
  expect(await sha256(result.writes[1].payload)).toBe(devcfg.result_sha256)
  expect(await sha256(nor)).toBe(before)
  install(nor, result.writes)
  expect(await sha256(nor)).toBe(result.norSha256)
  expect(await prepareUboot(nor, manifest, noDownload)).toEqual({ writes: [], bytes: 0, norSha256: result.norSha256 })
})

test('adds only the missing boot firmware change', async () => {
  const first = await fixture()
  const { xbl, devcfg } = first.manifest.variants[0]
  const complete = await prepareUboot(first.nor, first.manifest, async () => first.template)
  install(first.nor, complete.writes.slice(0, 1))
  const onlyDevcfg = await prepareUboot(first.nor, first.manifest, noDownload)
  expect(onlyDevcfg.writes.map((write) => write.offset)).toEqual([devcfg.offset])
  expect(onlyDevcfg.norSha256).toBe(complete.norSha256)
  const second = await fixture()
  install(second.nor, complete.writes.slice(1))
  const onlyXbl = await prepareUboot(second.nor, second.manifest, async () => second.template)
  expect(onlyXbl.writes.map((write) => write.offset)).toEqual([xbl.offset])
  expect(onlyXbl.norSha256).toBe(complete.norSha256)
})

test('rejects a DEVCFG change that differs from the signed bytes or result', async () => {
  const wrongBytes = await fixture()
  wrongBytes.manifest.variants[0].devcfg.edits[1].before = '00'
  // A DEVCFG that the signed edits do not explain selects no firmware variant.
  await expect(prepareUboot(wrongBytes.nor, wrongBytes.manifest, async () => wrongBytes.template)).rejects.toThrow('not supported')
  const wrongResult = await fixture()
  wrongResult.manifest.variants[0].devcfg.result_sha256 = '0'.repeat(64)
  await expect(prepareUboot(wrongResult.nor, wrongResult.manifest, async () => wrongResult.template)).rejects.toThrow('not supported')
})

test('completes another U-Boot build or an interrupted installation from the device ranges', async () => {
  const { nor, manifest, template, expected } = await fixture()
  const { xbl, devcfg } = manifest.variants[0]
  const complete = await prepareUboot(nor, manifest, async () => template)
  install(nor, complete.writes)
  // The device firmware range is in place. Other bytes come from another build or a partial write.
  nor[xbl.offset] ^= 0xff
  nor.set(Uint8Array.from({ length: 16 }, (_, i) => i), xbl.offset + 200)
  const repaired = await prepareUboot(nor, manifest, async () => template)
  expect(repaired.writes.map((write) => write.offset)).toEqual([xbl.offset])
  expect(repaired.writes[0].payload.subarray(0, expected.length)).toEqual(expected)
  expect(repaired.norSha256).toBe(complete.norSha256)
  // One of the two DEVCFG edits is written.
  const partial = await fixture()
  install(partial.nor, complete.writes.slice(0, 1))
  const first = devcfg.edits[0]
  partial.nor.set(Uint8Array.from(first.after.match(/../g)!, (pair) => parseInt(pair, 16)), devcfg.offset + first.offset)
  const rest = await prepareUboot(partial.nor, partial.manifest, async () => partial.template)
  expect(rest.writes.map((write) => write.offset)).toEqual([devcfg.offset])
  expect(rest.norSha256).toBe(complete.norSha256)
})

test('rejects an unknown XBL with a changed device range', async () => {
  const { nor, manifest, template } = await fixture()
  const { xbl } = manifest.variants[0]
  install(nor, (await prepareUboot(nor, manifest, async () => template)).writes)
  nor[xbl.offset + 70] ^= 0xff
  await expect(prepareUboot(nor, manifest, async () => template)).rejects.toThrow('not supported')
})

test('rejects malformed DEVCFG edits', async () => {
  const cases: [string, (devcfg: BootManifest['variants'][0]['devcfg']) => void][] = [
    ['overlapping', (devcfg) => { devcfg.edits[1].offset = 9 }],
    ['invalid DEVCFG edit', (devcfg) => { devcfg.edits[0].after = 'ZZ00' }],
    ['range', (devcfg) => { devcfg.edits[1].offset = 4096 }],
    ['invalid DEVCFG edit', (devcfg) => { devcfg.edits[0].after = '00' }],
    ['invalid DEVCFG change', (devcfg) => { devcfg.offset += 4096 }],
    ['invalid DEVCFG edits', (devcfg) => { devcfg.edits = [] }],
  ]
  for (const [message, damage] of cases) {
    const { manifest } = await fixture()
    damage(manifest.variants[0].devcfg)
    expect(() => parseBootManifest(encode(manifest))).toThrow(message)
  }
})

test('rejects an unrecognized boot-chain revision before downloading a template', async () => {
  const { nor, manifest } = await fixture()
  nor[manifest.variants[0].reads[4].offset] ^= 1
  await expect(prepareUboot(nor, manifest, noDownload)).rejects.toThrow('not supported')
})

test('rejects damaged GPT and malformed copy ranges', async () => {
  const { nor, manifest } = await fixture()
  nor[8192] ^= 1
  await expect(prepareUboot(nor, manifest)).rejects.toThrow('checksum')
  manifest.variants[0].copies[0].target = 4096
  expect(() => parseBootManifest(encode(manifest))).toThrow('range')
})

test('rejects a generated image with the wrong digest', async () => {
  const { nor, manifest, template } = await fixture()
  template[0] ^= 1
  await expect(prepareUboot(nor, manifest, async () => template)).rejects.toThrow('validated image')
})

test('rejects duplicate or missing boot-chain checks', async () => {
  const { manifest } = await fixture()
  manifest.variants[0].reads[1].name = 'XBL'
  expect(() => parseBootManifest(encode(manifest))).toThrow('duplicate')
})

// Reference dumps stay outside Git. This opt-in integration test proves that
// stock UEFI decompression and installed-U-Boot conversion match the CLI image.
describe.skipIf(!process.env.UBOOT_REFERENCE_DIR)('private firmware fixtures', () => {
  test('matches the signed expected output for every reference', async () => {
    const root = process.env.UBOOT_REFERENCE_DIR!
    const manifest = parseBootManifest(new Uint8Array(await readFile(join(root, 'uboot.json'))))
    const paths = JSON.parse(await readFile(join(root, 'references.json'), 'utf8')) as string[]
    for (const path of paths) {
      const nor = new Uint8Array(await readFile(path))
      const before = await sha256(nor)
      const result = await prepareUboot(nor, manifest, async (url) => new Uint8Array(await readFile(join(root, basename(url)))))
      expect(result.bytes).toBeGreaterThan(0)
      expect(await sha256(nor)).toBe(before)
      const original = nor.slice()
      install(nor, result.writes)
      expect(await sha256(nor)).toBe(result.norSha256)
      expect((await prepareUboot(nor, manifest)).writes).toEqual([])
      // From an installed U-Boot, a power cut can leave any part of the differing sectors written.
      if (basename(path).endsWith('-stock.bin')) continue
      const differing: number[] = []
      for (let offset = 0; offset < nor.length; offset += 4096) {
        if (!nor.subarray(offset, offset + 4096).every((byte, i) => original[offset + i] === byte)) differing.push(offset)
      }
      for (const count of [1, differing.length >> 1, differing.length - 1]) {
        const partial = original.slice()
        for (const offset of differing.slice(0, count)) partial.set(nor.subarray(offset, offset + 4096), offset)
        const download = async (url: string) => new Uint8Array(await readFile(join(root, basename(url))))
        const repaired = await prepareUboot(partial, manifest, download)
        install(partial, repaired.writes)
        expect(await sha256(partial)).toBe(result.norSha256)
      }
    }
  }, 120000)
})
