import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const SIZES = [1024, 512, 256, 128, 64, 32, 16];
const SUPERSAMPLE = 4;

const BACKGROUND = { inset: 100 / 1024, radius: 185 / 1024, color: [31, 77, 58] };
const BALL = { cx: 0.5, cy: 0.5, r: 0.29, color: [217, 242, 74] };
const HOLE_COLOR = [120, 150, 30];
const HOLE_RADIUS = 0.036;
const HOLES = [[0.5, 0.5], ...ring(6, 0.135, 0), ...ring(9, 0.235, Math.PI / 9)].map(
  ([cx, cy]) => ({ cx, cy, r: HOLE_RADIUS }),
);

function ring(count, radius, phase) {
  return Array.from({ length: count }, (_, index) => {
    const angle = phase + (index * 2 * Math.PI) / count;
    return [0.5 + radius * Math.cos(angle), 0.5 + radius * Math.sin(angle)];
  });
}

function insideRoundedSquare(x, y) {
  const { inset, radius } = BACKGROUND;
  const min = inset + radius;
  const max = 1 - inset - radius;
  const dx = Math.max(min - x, 0, x - max);
  const dy = Math.max(min - y, 0, y - max);
  return dx * dx + dy * dy <= radius * radius;
}

function insideCircle(x, y, circle) {
  const dx = x - circle.cx;
  const dy = y - circle.cy;
  return dx * dx + dy * dy <= circle.r * circle.r;
}

function sampleColor(x, y) {
  if (!insideRoundedSquare(x, y)) {
    return null;
  }
  if (!insideCircle(x, y, BALL)) {
    return BACKGROUND.color;
  }
  return HOLES.some((hole) => insideCircle(x, y, hole)) ? HOLE_COLOR : BALL.color;
}

function rasterize(size) {
  const pixels = Buffer.alloc(size * size * 4);
  const samples = SUPERSAMPLE * SUPERSAMPLE;
  for (let py = 0; py < size; py += 1) {
    for (let px = 0; px < size; px += 1) {
      let covered = 0;
      const sum = [0, 0, 0];
      for (let sy = 0; sy < SUPERSAMPLE; sy += 1) {
        for (let sx = 0; sx < SUPERSAMPLE; sx += 1) {
          const color = sampleColor(
            (px + (sx + 0.5) / SUPERSAMPLE) / size,
            (py + (sy + 0.5) / SUPERSAMPLE) / size,
          );
          if (color !== null) {
            covered += 1;
            sum[0] += color[0];
            sum[1] += color[1];
            sum[2] += color[2];
          }
        }
      }
      const offset = (py * size + px) * 4;
      if (covered > 0) {
        pixels[offset] = Math.round(sum[0] / covered);
        pixels[offset + 1] = Math.round(sum[1] / covered);
        pixels[offset + 2] = Math.round(sum[2] / covered);
        pixels[offset + 3] = Math.round((covered * 255) / samples);
      }
    }
  }
  return pixels;
}

const CRC_TABLE = Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit += 1) {
    value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  }
  return value >>> 0;
});

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const typeAndData = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typeAndData));
  return Buffer.concat([length, typeAndData, crc]);
}

function encodePng(size, pixels) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 6, 0, 0, 0], 8);
  const rowBytes = size * 4;
  const raw = Buffer.alloc((rowBytes + 1) * size);
  for (let row = 0; row < size; row += 1) {
    pixels.copy(raw, row * (rowBytes + 1) + 1, row * rowBytes, (row + 1) * rowBytes);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", header),
    pngChunk("IDAT", zlib.deflateSync(raw, { level: 9 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function encodeIcns(pngs) {
  const entries = [
    ["ic10", 1024],
    ["ic14", 512],
    ["ic09", 512],
    ["ic13", 256],
    ["ic08", 256],
    ["ic07", 128],
    ["ic12", 64],
    ["ic11", 32],
  ].map(([type, size]) => {
    const data = pngs.get(size);
    const header = Buffer.alloc(8);
    header.write(type, 0, "ascii");
    header.writeUInt32BE(data.length + 8, 4);
    return Buffer.concat([header, data]);
  });
  const body = Buffer.concat(entries);
  const header = Buffer.alloc(8);
  header.write("icns", 0, "ascii");
  header.writeUInt32BE(body.length + 8, 4);
  return Buffer.concat([header, body]);
}

function encodeIco(pngs) {
  const sizes = [256, 64, 32, 16];
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(sizes.length, 4);
  let offset = header.length + sizes.length * 16;
  const directory = sizes.map((size) => {
    const data = pngs.get(size);
    const entry = Buffer.alloc(16);
    entry.writeUInt8(size >= 256 ? 0 : size, 0);
    entry.writeUInt8(size >= 256 ? 0 : size, 1);
    entry.writeUInt16LE(1, 4);
    entry.writeUInt16LE(32, 6);
    entry.writeUInt32LE(data.length, 8);
    entry.writeUInt32LE(offset, 12);
    offset += data.length;
    return entry;
  });
  return Buffer.concat([header, ...directory, ...sizes.map((size) => pngs.get(size))]);
}

const assetsDir = path.resolve(import.meta.dirname, "..", "assets");
const pngs = new Map(SIZES.map((size) => [size, encodePng(size, rasterize(size))]));

fs.mkdirSync(assetsDir, { recursive: true });
fs.writeFileSync(path.join(assetsDir, "icon.png"), pngs.get(1024));
fs.writeFileSync(path.join(assetsDir, "icon.icns"), encodeIcns(pngs));
fs.writeFileSync(path.join(assetsDir, "icon.ico"), encodeIco(pngs));
