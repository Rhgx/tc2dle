import { createHash } from "node:crypto";
import { access, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { JSDOM } from "jsdom";
import sharp from "sharp";
import { cleanText } from "./text.ts";

type AssetItem = {
  fileName?: string;
  name: string;
  namePrefix?: string;
  url: string;
};

type AssetPathMap = Map<string, string>;

export function normalizeImageUrl(url: string): string {
  if (!url) return "";
  const absolute = url.startsWith("//")
    ? `https:${url}`
    : url.startsWith("/")
      ? `https://typicalcolors2.fandom.com${url}`
      : url;

  if (!absolute.includes("static.wikia.nocookie.net")) return absolute;

  const parsed = new URL(absolute);
  const latestIndex = parsed.pathname.indexOf("/revision/latest");
  if (latestIndex < 0) return absolute;

  const cb = parsed.searchParams.get("cb");
  parsed.pathname = parsed.pathname.slice(0, latestIndex + "/revision/latest".length);
  parsed.search = cb ? `?cb=${encodeURIComponent(cb)}` : "";
  return parsed.toString();
}

export function getImageUrl(img: Element | null): string {
  if (!img) return "";
  const raw = img.getAttribute("data-src") || img.getAttribute("src") || "";
  return normalizeImageUrl(raw);
}

// Used for new items the wiki's list pages have not caught up with yet: their own page's infobox has the icon.
export async function fetchInfoboxImageUrl(page: string): Promise<string> {
  const url = `https://typicalcolors2.fandom.com/api.php?action=parse&page=${encodeURIComponent(page)}&prop=text&format=json&origin=*`;
  const response = await fetch(url);
  if (!response.ok) throw new Error(`TC2 wiki request failed with ${response.status}: ${page}`);
  const html = (await response.json())?.parse?.text?.["*"];
  const imageUrl = typeof html === "string" ? getImageUrl(new JSDOM(html).window.document.querySelector(".portable-infobox img")) : "";
  if (!imageUrl) throw new Error(`No infobox image found on the ${page} wiki page.`);
  return imageUrl;
}

export function isStaticBackgroundUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return !/\.(gif)(?:$|[/?#])/i.test(parsed.pathname);
  } catch {
    return false;
  }
}

export async function downloadAssets(
  items: AssetItem[],
  directoryPath: string,
  publicPrefix: string,
  projectRoot: string,
): Promise<AssetPathMap> {
  await prepareAssetDirectory(directoryPath, projectRoot);

  const uniqueItems = uniqueByUrl(items);
  const pathByUrl: AssetPathMap = new Map();
  let cursor = 0;
  const workerCount = 8;

  async function worker() {
    while (cursor < uniqueItems.length) {
      const item = uniqueItems[cursor];
      cursor += 1;

      const baseName = item.namePrefix || slugifyFileName(item.name);
      const fileName = item.fileName || `${baseName}-${hashValue(item.url)}.webp`;
      const outputPath = path.join(directoryPath, fileName);
      await writeAsset(item.url, outputPath, directoryPath, path.parse(fileName).name);
      pathByUrl.set(item.url, `${publicPrefix}/${fileName}`);
    }
  }

  await Promise.all(Array.from({ length: Math.min(workerCount, uniqueItems.length) }, worker));
  await canonicalizeDuplicateAssets(uniqueItems, directoryPath, publicPrefix, pathByUrl);
  await pruneAssetDirectory(directoryPath, new Set([...pathByUrl.values()].map((url) => path.basename(url))));
  return pathByUrl;
}

function uniqueByUrl(items: AssetItem[]): AssetItem[] {
  return [...new Map(items.filter((item) => item.url).map((item) => [item.url, item])).values()];
}

function slugifyFileName(value: string): string {
  return cleanText(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64) || "asset";
}

function hashValue(value: string): string {
  return createHash("sha1").update(value).digest("hex").slice(0, 10);
}

async function prepareAssetDirectory(directoryPath: string, projectRoot: string): Promise<void> {
  const resolved = path.resolve(directoryPath);
  const publicRoot = path.join(projectRoot, "public");
  if (!resolved.startsWith(publicRoot)) {
    throw new Error(`Refusing to clean asset directory outside public: ${resolved}`);
  }

  await mkdir(resolved, { recursive: true });
}

async function writeAsset(url: string, outputPath: string, directoryPath: string, outputBaseName: string): Promise<void> {
  if (await fileExists(outputPath)) return;

  const existingPath = await findExistingAsset(directoryPath, outputBaseName);
  if (existingPath) {
    await writeWebpAsset(await readExistingAsset(existingPath), outputPath);
    return;
  }

  // The wiki image CDN serves a Cloudflare challenge to requests without a wiki Referer.
  let response = await fetch(url, { headers: { Referer: "https://typicalcolors2.fandom.com/" } });
  // Fandom can challenge even requests with a Referer. Only proxy public wiki images.
  if (response.status === 403 && url.startsWith("https://static.wikia.nocookie.net/tc2/")) {
    await response.body?.cancel();
    response = await fetch(`https://wsrv.nl/?url=${encodeURIComponent(url.slice(8))}&output=png`);
  }
  if (!response.ok) throw new Error(`Asset request failed with ${response.status}: ${url}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  await writeWebpAsset(bytes, outputPath);
}

async function writeWebpAsset(bytes: Buffer, outputPath: string): Promise<void> {
  const webp = await sharp(bytes).webp({ quality: 82, effort: 5 }).toBuffer();
  await writeFile(outputPath, webp);
}

async function findExistingAsset(directoryPath: string, outputBaseName: string): Promise<string> {
  const entries = await readdir(directoryPath).catch(() => []);
  const match = entries.find((entry) => path.parse(entry).name === outputBaseName && path.extname(entry).toLowerCase() !== ".webp");
  return match ? path.join(directoryPath, match) : "";
}

async function readExistingAsset(filePath: string): Promise<Buffer> {
  return readFile(filePath);
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

export async function pruneAssetDirectory(directoryPath: string, expectedFileNames: Set<string>): Promise<void> {
  const entries = await readdir(directoryPath).catch(() => []);
  await Promise.all(entries.map(async (entry) => {
    if (expectedFileNames.has(entry)) return;
    await rm(path.join(directoryPath, entry), { force: true, recursive: true });
  }));
}

async function canonicalizeDuplicateAssets(
  uniqueItems: AssetItem[],
  directoryPath: string,
  publicPrefix: string,
  pathByUrl: AssetPathMap,
): Promise<void> {
  const pathByContentHash = new Map<string, string>();

  for (const item of uniqueItems) {
    const publicPath = pathByUrl.get(item.url);
    if (!publicPath) continue;

    const fileName = path.basename(publicPath);
    const bytes = await readFile(path.join(directoryPath, fileName));
    const contentHash = hashBytes(bytes);
    const canonicalPath = pathByContentHash.get(contentHash);

    if (canonicalPath) {
      pathByUrl.set(item.url, canonicalPath);
    } else {
      pathByContentHash.set(contentHash, `${publicPrefix}/${fileName}`);
    }
  }
}

function hashBytes(bytes: Buffer): string {
  return createHash("sha1").update(bytes).digest("hex");
}

export async function summarizeAssetDirectory(directoryPath: string): Promise<{ count: number; bytes: number }> {
  const entries = await readdir(directoryPath).catch(() => []);
  let count = 0;
  let bytes = 0;

  await Promise.all(entries.map(async (entry) => {
    const filePath = path.join(directoryPath, entry);
    const info = await stat(filePath);
    if (!info.isFile()) return;
    count += 1;
    bytes += info.size;
  }));

  return { count, bytes };
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
