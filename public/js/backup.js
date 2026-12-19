import {
  strFromU8,
  strToU8,
  unzipSync,
  zipSync,
} from "../vendor/fflate.esm.mjs";

export const MAX_ZIP_BYTES = 50 * 1024 * 1024;
export const MAX_UNZIPPED_BYTES = 200 * 1024 * 1024;
export const MAX_IMPORT_ENTRIES = 10000;

const MIME_BY_EXT = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  gif: "image/gif",
};

export function extensionForMime(type = "") {
  if (type === "image/webp") return "webp";
  if (type === "image/png") return "png";
  if (type === "image/gif") return "gif";
  return "jpg";
}

export function mimeForName(name = "") {
  const ext = String(name).split(".").pop()?.toLowerCase() || "";
  return MIME_BY_EXT[ext] || "image/jpeg";
}

/**
 * Build a ZIP containing manifest.json and binary photos.
 * Photos are already compressed; storing them avoids wasting CPU on recompression.
 */
export function createBackupZip(manifest, photos) {
  const files = {
    "manifest.json": [strToU8(JSON.stringify(manifest)), { level: 6 }],
  };
  for (const photo of photos) {
    files[photo.name] = [photo.bytes, { level: 0 }];
  }
  const bytes = zipSync(files, { mtime: new Date(manifest.exportedAt) });
  return new Blob([bytes], { type: "application/zip" });
}

/**
 * Read an AEROLOG ZIP with hard limits on compressed file size, entry count,
 * and total expanded bytes. Filtering happens before inflation in fflate.
 */
export function readBackupZip(buffer) {
  if (buffer.byteLength > MAX_ZIP_BYTES) {
    throw new Error("ZIP 文件超过 50MB，请导入拆分后的单个备份文件。");
  }
  let expanded = 0;
  let entryCount = 0;
  let tooLarge = false;
  let tooMany = false;
  let files;
  try {
    files = unzipSync(new Uint8Array(buffer), {
      filter(file) {
        entryCount += 1;
        if (entryCount > MAX_IMPORT_ENTRIES + 10) {
          tooMany = true;
          return false;
        }
        expanded += Number(file.originalSize) || 0;
        if (expanded > MAX_UNZIPPED_BYTES) {
          tooLarge = true;
          return false;
        }
        return file.name === "manifest.json" || /^photos\/[A-Za-z0-9._-]+$/.test(file.name);
      },
    });
  } catch {
    throw new Error("ZIP 文件损坏，或不是受支持的压缩格式。");
  }
  if (tooLarge) throw new Error("ZIP 解压后的总大小超过 200MB，已停止导入。");
  if (tooMany) throw new Error("ZIP 中的文件数量过多，已停止导入。");
  if (!files["manifest.json"]) {
    throw new Error("这个 ZIP 里没有 AEROLOG 备份清单。");
  }
  let manifest;
  try {
    manifest = JSON.parse(strFromU8(files["manifest.json"]));
  } catch {
    throw new Error("备份清单损坏，无法读取 ZIP。");
  }
  if (
    manifest?.app !== "AEROLOG" ||
    manifest?.format !== "zip" ||
    manifest?.version !== 1 ||
    !Array.isArray(manifest?.entries)
  ) {
    throw new Error("这个 ZIP 不是有效的 AEROLOG 备份。");
  }
  if (manifest.entries.length > MAX_IMPORT_ENTRIES) {
    throw new Error("备份中的档案数量过多。");
  }
  return { manifest, files };
}
