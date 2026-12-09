import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { deflateRawSync } from "node:zlib";

const LOCAL_HEADER_SIGNATURE = 0x04034b50;
const CENTRAL_HEADER_SIGNATURE = 0x02014b50;
const END_OF_CENTRAL_DIRECTORY_SIGNATURE = 0x06054b50;
const UTF8_FLAG = 0x0800;
const DEFLATE_METHOD = 8;
const VERSION = 20;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc = (CRC_TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function dosDateTime(date: Date): { time: number; date: number } {
  const year = Math.max(1980, date.getFullYear());
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2);
  const day = (year - 1980) << 9;
  const month = (date.getMonth() + 1) << 5;
  const dayOfMonth = date.getDate();
  return { time: time & 0xffff, date: (day | month | dayOfMonth) & 0xffff };
}

export interface ZipArchiveResult {
  destination: string;
  sha256: string;
  sourceSha256: string;
  size: number;
  uncompressedSize: number;
  entryName: string;
}

/**
 * Writes a single-file ZIP container (deflate) and returns the digest of the
 * archive bytes. The caller has already validated the source hash; this helper
 * only performs the bounded write and lets fs-guard keep ownership of every
 * filesystem mutation.
 */
export async function writeZipArchive(sourcePath: string, destination: string): Promise<ZipArchiveResult> {
  const data = await readFile(sourcePath);
  const entryName = path.basename(sourcePath).replace(/[\\/]/g, "_");
  if (entryName.length === 0) throw new Error(`Cannot derive a ZIP entry name from ${sourcePath}`);

  const compressed = deflateRawSync(data, { level: 9 });
  const checksum = crc32(data);
  const { time, date } = dosDateTime(new Date());
  const nameBytes = Buffer.from(entryName, "utf8");
  const localHeader = Buffer.alloc(30);
  localHeader.writeUInt32LE(LOCAL_HEADER_SIGNATURE, 0);
  localHeader.writeUInt16LE(VERSION, 4);
  localHeader.writeUInt16LE(UTF8_FLAG, 6);
  localHeader.writeUInt16LE(DEFLATE_METHOD, 8);
  localHeader.writeUInt16LE(time, 10);
  localHeader.writeUInt16LE(date, 12);
  localHeader.writeUInt32LE(checksum, 14);
  localHeader.writeUInt32LE(compressed.length, 18);
  localHeader.writeUInt32LE(data.length, 22);
  localHeader.writeUInt16LE(nameBytes.length, 26);
  localHeader.writeUInt16LE(0, 28);

  const centralHeader = Buffer.alloc(46);
  centralHeader.writeUInt32LE(CENTRAL_HEADER_SIGNATURE, 0);
  centralHeader.writeUInt16LE(VERSION, 4);
  centralHeader.writeUInt16LE(VERSION, 6);
  centralHeader.writeUInt16LE(UTF8_FLAG, 8);
  centralHeader.writeUInt16LE(DEFLATE_METHOD, 10);
  centralHeader.writeUInt16LE(time, 12);
  centralHeader.writeUInt16LE(date, 14);
  centralHeader.writeUInt32LE(checksum, 16);
  centralHeader.writeUInt32LE(compressed.length, 20);
  centralHeader.writeUInt32LE(data.length, 24);
  centralHeader.writeUInt16LE(nameBytes.length, 28);
  centralHeader.writeUInt16LE(0, 30);
  centralHeader.writeUInt16LE(0, 32);
  centralHeader.writeUInt16LE(0, 34);
  centralHeader.writeUInt16LE(0, 36);
  centralHeader.writeUInt32LE(0, 38);
  centralHeader.writeUInt32LE(0, 42);

  const centralOffset = localHeader.length + nameBytes.length + compressed.length;
  const centralSize = centralHeader.length + nameBytes.length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(END_OF_CENTRAL_DIRECTORY_SIGNATURE, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(centralOffset, 16);
  eocd.writeUInt16LE(0, 20);

  const archive = Buffer.concat([localHeader, nameBytes, compressed, centralHeader, nameBytes, eocd]);
  const parent = path.dirname(destination);
  await mkdir(parent, { recursive: true });
  const tempPath = path.join(parent, `.pifv-zip-${randomBytes(6).toString("hex")}.tmp`);
  try {
    await writeFile(tempPath, archive, { flag: "wx" });
    await rename(tempPath, destination);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
  return {
    destination,
    sha256: createHash("sha256").update(archive).digest("hex"),
    sourceSha256: createHash("sha256").update(data).digest("hex"),
    size: archive.length,
    uncompressedSize: data.length,
    entryName,
  };
}
