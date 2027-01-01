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

test('read(length) stops immediately on a USB short packet or zero-length packet', async () => {
  const transferIn = vi
    .fn()
    .mockResolvedValueOnce({ status: 'ok', data: new DataView(new Uint8Array(16).fill(0x04).buffer) })
    .mockResolvedValueOnce({ status: 'ok', data: new DataView(new Uint8Array(32).fill(0x12).buffer) })
    .mockResolvedValueOnce({ status: 'ok', data: new DataView(new Uint8Array(0).buffer) })
    .mockResolvedValueOnce({ status: 'ok', data: new DataView(new Uint8Array(600).fill(0x5a).buffer) })
    .mockResolvedValueOnce({ status: 'ok', data: new DataView(new Uint8Array(512).fill(0x7e).buffer) })
    .mockResolvedValueOnce({ status: 'ok', data: new DataView(new Uint8Array(0).buffer) })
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

  expect((await transport.read(48)).byteLength).toBe(16)
  expect(transferIn).toHaveBeenCalledTimes(1)

  expect((await transport.read(48)).byteLength).toBe(32)
  expect(transferIn).toHaveBeenCalledTimes(2)

  expect((await transport.read(48)).byteLength).toBe(0)
  expect(transferIn).toHaveBeenCalledTimes(3)

  expect((await transport.read(4096)).byteLength).toBe(600)
  expect(transferIn).toHaveBeenCalledTimes(4)

  expect((await transport.read(4096)).byteLength).toBe(512)
  expect(transferIn).toHaveBeenCalledTimes(6)
})

test('read(length) continues across multiple full-packet bulk transfers for sector reads', async () => {
  const first = new Uint8Array(4096).fill(0x11)
  const second = new Uint8Array(4096).fill(0x22)
  const transferIn = vi
    .fn()
    .mockResolvedValueOnce({ status: 'ok', data: new DataView(first.buffer) })
    .mockResolvedValueOnce({ status: 'ok', data: new DataView(second.buffer) })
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

  const combined = await transport.read(8192)
  expect(combined.byteLength).toBe(8192)
  expect(combined[0]).toBe(0x11)
  expect(combined[4096]).toBe(0x22)
  expect(transferIn).toHaveBeenCalledTimes(2)
})
