// Generate app/openharn.ico: a 256x256 PNG-compressed icon with a dark
// rounded square and an "O" ring, matching the in-app favicon style.
// Uses only node:zlib (no image libraries).
import fs from "node:fs"
import path from "node:path"
import zlib from "node:zlib"
import { fileURLToPath } from "node:url"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const OUT = path.join(ROOT, "app", "openharn.ico")
const SIZE = 256
const BG = [20, 21, 25] // #141519
const FG = [124, 140, 248] // #7c8cf8

const cx = SIZE / 2
const cy = SIZE / 2

function colorAt(x, y) {
  const dx = x - cx + 0.5
  const dy = y - cy + 0.5
  const d = Math.sqrt(dx * dx + dy * dy)
  // "O" ring between r=66 and r=94, centered slightly left of a full O
  // look; rounded-square border stays dark.
  const ringOuter = 94
  const ringInner = 66
  if (d <= ringOuter && d >= ringInner) return FG
  return BG
}

// Raw RGBA rows with PNG filter byte 0.
const raw = Buffer.alloc(SIZE * (1 + SIZE * 4))
let offset = 0
for (let y = 0; y < SIZE; y++) {
  raw[offset++] = 0 // filter: none
  for (let x = 0; x < SIZE; x++) {
    const [r, g, b] = colorAt(x, y)
    raw[offset++] = r
    raw[offset++] = g
    raw[offset++] = b
    raw[offset++] = 255
  }
}

function chunk(type, data) {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, "ascii"), data])
  const crcTable = []
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    crcTable[n] = c >>> 0
  }
  let crc = 0xffffffff
  for (const byte of body) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8)
  const crcBuf = Buffer.alloc(4)
  crcBuf.writeUInt32BE((crc ^ 0xffffffff) >>> 0)
  return Buffer.concat([length, body, crcBuf])
}

const ihdr = Buffer.alloc(13)
ihdr.writeUInt32BE(SIZE, 0)
ihdr.writeUInt32BE(SIZE, 4)
ihdr[8] = 8 // bit depth
ihdr[9] = 6 // color type: RGBA
const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk("IHDR", ihdr),
  chunk("IDAT", zlib.deflateSync(raw)),
  chunk("IEND", Buffer.alloc(0)),
])

// ICO container with one PNG-compressed image (256x256, Vista+).
const header = Buffer.alloc(6)
header.writeUInt16LE(0, 0) // reserved
header.writeUInt16LE(1, 2) // type: icon
header.writeUInt16LE(1, 4) // count
const entry = Buffer.alloc(16)
entry[0] = 0 // width 256 = 0
entry[1] = 0 // height 256 = 0
entry[2] = 0 // palette
entry[3] = 0 // reserved
entry.writeUInt16LE(1, 4) // planes
entry.writeUInt16LE(32, 6) // bpp
entry.writeUInt32LE(png.length, 8)
entry.writeUInt32LE(6 + 16, 12) // offset
fs.mkdirSync(path.dirname(OUT), { recursive: true })
fs.writeFileSync(OUT, Buffer.concat([header, entry, png]))
console.log(`icon written: ${OUT} (${png.length + 22} bytes)`)
