import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

// APT tries the lowest numeric priority first. Keep every existing source
// and its architecture/suite restrictions; prefer only the known HTTPS archive.
export function preferUbuntuArchive(input) {
  const archive = /^https:\/\/archive\.ubuntu\.com\/ubuntu\/?$/u;
  const lines = input.split(/\r?\n/u);
  const isArchive = line => archive.test(line.trim().split(/\s+/u)[0]);
  if (!lines.some(isArchive)) return input;
  return lines.map(line => {
    const [url, ...metadata] = line.trim().split(/\s+/u);
    if (!/^https?:\/\//u.test(url)) return line;
    if (isArchive(line)) {
      return url + "\t" + ["priority:1", ...metadata.filter(value => !/^priority:/u.test(value))].join(" ");
    }
    if (!metadata.some(value => /^priority:[01]$/u.test(value))) return line;
    return url + "\t" + metadata.map(value => /^priority:[01]$/u.test(value) ? "priority:2" : value).join(" ");
  }).join(input.includes("\r\n") ? "\r\n" : "\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.stdout.write(preferUbuntuArchive(readFileSync(process.argv[2], "utf8")));
}
