import { afterEach, expect, test, vi } from 'vitest'
import { WebUsbTransport } from './webusb'

afterEach(() => vi.unstubAllGlobals())

test.each([
  [512, 512, 'USB 2'],
  [1024, 1024, 'USB 3'],
  [64, 64, 'USB Full Speed'],
  [512, 1024, 'USB speed unknown'],
  [256, 256, 'USB speed unknown'],
])('reports the active bulk link for %i/%i-byte endpoints', async (inputSize, outputSize, label) => {
  const device = {
    // Capability is deliberately USB 3 even for a negotiated USB 2 link.
    usbVersionMajor: 3,
    opened: true,
    configuration: { interfaces: [{ claimed: true, alternate: { endpoints: [
      { direction: 'in', type: 'bulk', packetSize: inputSize },
      { direction: 'out', type: 'bulk', packetSize: outputSize },
    ] } }] },
    close: vi.fn(),
  }
  vi.stubGlobal('navigator', { usb: { requestDevice: vi.fn().mockResolvedValue(device) } })
  const transport = new WebUsbTransport()
  expect(transport.connectionLabel).toBe('USB speed unknown')
  await transport.connect()
  expect(transport.connectionLabel).toBe(label)
  await transport.close()
  expect(transport.connectionLabel).toBe('USB speed unknown')
})

test('read slices DataView byteOffset and byteLength instead of returning full backing buffer', async () => {
  const backing = new Uint8Array([0xaa, 0xbb, 0x01, 0x02, 0x03, 0xcc, 0xdd])
  const device = {
    opened: true,
    configuration: { interfaces: [{ claimed: true, alternate: { endpoints: [
      { direction: 'in', type: 'bulk', endpointNumber: 1, packetSize: 512 },
      { direction: 'out', type: 'bulk', endpointNumber: 2, packetSize: 512 },
    ] } }] },
    transferIn: vi.fn().mockResolvedValue({ status: 'ok', data: new DataView(backing.buffer, 2, 3) }),
    close: vi.fn(),
  }
  vi.stubGlobal('navigator', { usb: { requestDevice: vi.fn().mockResolvedValue(device) } })
  const transport = new WebUsbTransport()
  await transport.connect()
  expect(Array.from(await transport.read())).toEqual([0x01, 0x02, 0x03])
})

test('read(length) coalesces bulk transfers up to 64 KiB and rounds small reads up to packetSize', async () => {
  const transferIn = vi
    .fn()
    .mockResolvedValueOnce({ status: 'ok', data: new DataView(new Uint8Array(65536).fill(1).buffer) })
    .mockResolvedValueOnce({ status: 'ok', data: new DataView(new Uint8Array(4096).fill(2).buffer) })
    .mockResolvedValueOnce({ status: 'ok', data: new DataView(new Uint8Array(48).fill(3).buffer) })
  const device = {
    opened: true,
    configuration: { interfaces: [{ claimed: true, alternate: { endpoints: [
      { direction: 'in', type: 'bulk', endpointNumber: 1, packetSize: 512 },
      { direction: 'out', type: 'bulk', endpointNumber: 2, packetSize: 512 },
    ] } }] },
    transferIn,
    close: vi.fn(),
  }
  vi.stubGlobal('navigator', { usb: { requestDevice: vi.fn().mockResolvedValue(device) } })
  const transport = new WebUsbTransport()
  await transport.connect()
  const large = await transport.read(65536 + 4096)
  expect(large.byteLength).toBe(65536 + 4096)
  expect(transferIn).toHaveBeenNthCalledWith(1, 1, 65536)
  expect(transferIn).toHaveBeenNthCalledWith(2, 1, 4096)
  const small = await transport.read(48)
  expect(small.byteLength).toBe(48)
  expect(transferIn).toHaveBeenNthCalledWith(3, 1, 512)
})
