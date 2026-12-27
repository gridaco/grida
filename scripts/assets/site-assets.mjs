import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

const TYPES = {
  ".avif": "image/avif",
  ".jpg": "image/jpeg",
  ".mp4": "video/mp4",
  ".png": "image/png",
  ".webm": "video/webm",
  ".webp": "image/webp",
};
const NAME = /^[a-z0-9-]+\/[a-z0-9-]+$/;

/**
 * Puts files where the website can load them, and writes down which file each
 * name means. A file is never replaced: other bytes get another address.
 */
export class SiteAssets {
  /**
   * @param {object} options
   * @param {string} options.origin Where visitors load the files from.
   * @param {string} options.manifest Path of `assets.json`.
   * @param {string} options.served The web app's `public` directory.
   * @param {string} options.kept Where a file goes once it is hosted.
   * @param {(key: string, file: string, type: string) => Promise<void>} options.put
   * @param {typeof fetch} [options.fetch]
   * @param {() => Date} [options.now]
   */
  constructor({ fetch = globalThis.fetch, now = () => new Date(), ...rest }) {
    Object.assign(this, rest, { fetch, now });
  }

  /** The address of these bytes: the website's folder, the month they were added, what for, and their own hash. */
  static key(name, file, sha256, date) {
    if (!NAME.test(name))
      throw new Error(`"${name}" should look like "home/reel"`);
    const extension = path.extname(file).toLowerCase();
    if (!TYPES[extension])
      throw new Error(`${file}: ${extension || "no extension"} is not allowed`);
    const month = date.toISOString().slice(0, 7);
    return `www/${month}/${name}.${sha256.slice(0, 12)}${extension}`;
  }

  async read() {
    return JSON.parse(await readFile(this.manifest, "utf8"));
  }

  /** Hosts one file under a name. Hosting the same bytes again changes nothing. */
  async push(name, file) {
    const entries = await this.read();
    const bytes = await readFile(file);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const before = entries[name];
    let entry = before;
    if (entry?.sha256 !== sha256 || entry.url.startsWith("/")) {
      const key = SiteAssets.key(name, file, sha256, this.now());
      const url = `${this.origin}/${key}`;
      entry = { url, sha256, size: bytes.length };
      if (await this.problem(entry)) {
        const type = TYPES[path.extname(file).toLowerCase()];
        await this.put(key, file, type);
      }
    }
    // What counts is what a visitor gets, not what the upload reported.
    const problem = await this.problem(entry);
    if (problem) throw new Error(`${name}: ${problem}. Nothing was recorded.`);
    await this.write({ ...entries, [name]: entry });
    try {
      await this.keep(file, entry);
    } catch (error) {
      // Still listed as it was, so that the next push tries again.
      await this.write({ ...entries, [name]: before });
      throw error;
    }
    return entry;
  }

  async write(entries) {
    await writeFile(this.manifest, `${JSON.stringify(entries, null, 2)}\n`);
  }

  /** Names whose files are still served by the web app itself. */
  async local() {
    return Object.entries(await this.read())
      .filter(([, { url }]) => url.startsWith("/"))
      .map(([name, { url }]) => [name, path.join(this.served, url)]);
  }

  /** How many files are hosted, and what is wrong with the ones that have a problem. */
  async check() {
    const hosted = Object.entries(await this.read()).filter(
      ([, { url }]) => !url.startsWith("/")
    );
    const problems = await Promise.all(
      hosted.map(async ([name, entry]) => [name, await this.problem(entry)])
    );
    return {
      hosted: hosted.length,
      problems: problems.filter(([, problem]) => problem),
    };
  }

  async problem({ url, sha256, size }) {
    const response = await this.fetch(url, { cache: "no-store" });
    if (!response.ok) return `${url} answers ${response.status}`;
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length !== size)
      return `${url} has ${bytes.length} bytes, not ${size}`;
    const actual = createHash("sha256").update(bytes).digest("hex");
    return actual === sha256 ? null : `${url} holds other bytes`;
  }

  /** Takes a hosted file out of the web app, so it is not committed by mistake. */
  async keep(file, { url }) {
    const within = path.relative(this.served, path.resolve(file));
    if (within.startsWith("..") || path.isAbsolute(within)) return;
    const target = path.join(this.kept, new URL(url).pathname);
    await mkdir(path.dirname(target), { recursive: true });
    await rename(file, target);
  }
}
