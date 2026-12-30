export interface Mention {
  index: number;
  /** As typed, with the "@". */
  text: string;
  /** The uploaded file it names, if it names one. */
  fileName?: string;
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** "@file" mentions in a message. Uploaded names are matched whole, spaces and all. */
export function findMentions(value: string, fileNames: string[]): Mention[] {
  // Longest first, so "notes.pdf" does not win over "old notes.pdf".
  const known = [...fileNames].sort((a, b) => b.length - a.length).map(escape);
  const other = "[^\\s@]+\\.[a-zA-Z0-9]+";
  const pattern = known.length ? `@(?:(${known.join("|")})(?![A-Za-z0-9])|${other})` : `@(?:${other})`;
  return [...value.matchAll(new RegExp(pattern, "g"))].map((match) => ({
    index: match.index,
    text: match[0],
    fileName: match[1],
  }));
}
