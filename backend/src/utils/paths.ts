/**
 * True when a value from a request is safe to use as one file or folder name:
 * not empty, not "." or "..", without separators and short enough for the disk.
 */
export const isPathSegment = (value: unknown): value is string =>
  typeof value === "string" && !/^\.{0,2}$|[/\\\0]/.test(value) && Buffer.byteLength(value) <= 255;

/** The extension of an uploaded file's name if it is a plain one, else nothing. */
export const safeExtension = (name: string): string => /\.[a-z0-9]{1,10}$/i.exec(name)?.[0] ?? "";
