import { inflateRawSync } from "node:zlib";

const END = 0x06054b50; // End of central directory
const ENTRY = 0x02014b50; // Central directory entry

// A small archive can expand to fill memory. No real XML part is near this.
const MAX_ENTRY_BYTES = 100 * 1024 * 1024;
const MAX_TOTAL_BYTES = 200 * 1024 * 1024;

/** Read text files out of a ZIP archive, such as a .docx or .pptx. */
export class Zip {
  private readonly data: Buffer;
  private inflated = 0;
  private readonly entries = new Map<string, { method: number; size: number; offset: number }>();

  constructor(source: ArrayBuffer) {
    const data = (this.data = Buffer.from(source));
    // The end record is last, before a comment of at most 64 KB.
    let end = data.length - 22;
    const earliest = Math.max(0, end - 0xffff);
    while (end >= earliest && data.readUInt32LE(end) !== END) end--;
    if (end < earliest) throw new Error("The file is not a valid Office document");

    let position = data.readUInt32LE(end + 16);
    for (let left = data.readUInt16LE(end + 10); left > 0; left--) {
      if (data.readUInt32LE(position) !== ENTRY) throw new Error("The file is corrupted");
      const nameEnd = position + 46 + data.readUInt16LE(position + 28);
      this.entries.set(data.toString("utf8", position + 46, nameEnd), {
        method: data.readUInt16LE(position + 10),
        size: data.readUInt32LE(position + 20),
        offset: data.readUInt32LE(position + 42),
      });
      position = nameEnd + data.readUInt16LE(position + 30) + data.readUInt16LE(position + 32);
    }
  }

  get paths(): string[] {
    return [...this.entries.keys()];
  }

  text(path: string): string | undefined {
    const entry = this.entries.get(path);
    if (!entry) return undefined;
    const { data } = this;
    // The local header repeats the name, with extra fields of its own.
    const start =
      entry.offset + 30 + data.readUInt16LE(entry.offset + 26) + data.readUInt16LE(entry.offset + 28);
    const bytes = data.subarray(start, start + entry.size);
    if (entry.method !== 0 && entry.method !== 8) {
      throw new Error("The file uses an unsupported compression method");
    }
    // Stored parts count too: many entries can point at the same bytes.
    const content =
      entry.method === 0 ? bytes : inflateRawSync(bytes, { maxOutputLength: MAX_ENTRY_BYTES });
    if ((this.inflated += content.length) > MAX_TOTAL_BYTES) {
      throw new Error("The file is too large once unpacked");
    }
    return content.toString("utf8");
  }
}
