/**
 * Unpacks the prebuilt macOS app for `ai-usage-hub menubar`. Apart from the
 * CLI so that a test can run it on a folder of its own.
 */
import { execFileSync } from "node:child_process";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import path from "node:path";

const EOCD_SIGNATURE = 0x06054b50;
const ZIP64_LOCATOR_SIGNATURE = 0x07064b50;
const ZIP64_EOCD_SIGNATURE = 0x06064b50;
const CD_ENTRY_SIGNATURE = 0x02014b50;
const LOCAL_HEADER_SIGNATURE = 0x04034b50;
const MAX_ZIP_COMMENT = 65_535;
const MAX_ZIP_BYTES = 256 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 20_000;
const MAX_UNCOMPRESSED_BYTES = 512 * 1024 * 1024;

/** The version in the text of an app's Info.plist, or null without one. */
export function versionInPlist(plist) {
  return (
    plist.match(
      /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/,
    )?.[1] ?? null
  );
}

/** The version an app bundle says it is, or null when there is none to read. */
export function readAppVersion(appPath) {
  try {
    return versionInPlist(
      readFileSync(path.join(appPath, "Contents", "Info.plist"), "utf8"),
    );
  } catch {
    return null;
  }
}

function readZip64Fields(extra, needUncompressed, needCompressed, needLocalOffset) {
  let offset = 0;
  let uncompressed = null;
  let compressed = null;
  let localOffset = null;
  while (offset + 4 <= extra.length) {
    const headerId = extra.readUInt16LE(offset);
    const dataSize = extra.readUInt16LE(offset + 2);
    offset += 4;
    if (offset + dataSize > extra.length) break;
    if (headerId === 0x0001) {
      let cursor = offset;
      if (needUncompressed && cursor + 8 <= offset + dataSize) {
        uncompressed = Number(extra.readBigUInt64LE(cursor));
        cursor += 8;
      }
      if (needCompressed && cursor + 8 <= offset + dataSize) {
        compressed = Number(extra.readBigUInt64LE(cursor));
        cursor += 8;
      }
      if (needLocalOffset && cursor + 8 <= offset + dataSize) {
        localOffset = Number(extra.readBigUInt64LE(cursor));
      }
      break;
    }
    offset += dataSize;
  }
  return { uncompressed, compressed, localOffset };
}

/**
 * Parses a ZIP archive's Central Directory directly in Node so path traversal
 * (Zip-Slip), symlink entries, special device files, and zip bombs are caught
 * before any extractor touches the filesystem.
 */
export function inspectZipEntries(zipPath) {
  const fileStat = statSync(zipPath);
  if (!fileStat.isFile()) {
    throw new Error(`${zipPath} is not a regular file`);
  }
  if (fileStat.size < 22 || fileStat.size > MAX_ZIP_BYTES) {
    throw new Error(`${zipPath} is not a valid zip archive`);
  }
  const buffer = readFileSync(zipPath);
  let eocdOffset = -1;
  const minOffset = Math.max(0, buffer.length - 22 - MAX_ZIP_COMMENT);
  for (let offset = buffer.length - 22; offset >= minOffset; offset -= 1) {
    if (buffer.readUInt32LE(offset) !== EOCD_SIGNATURE) continue;
    const commentLength = buffer.readUInt16LE(offset + 20);
    if (offset + 22 + commentLength === buffer.length) {
      eocdOffset = offset;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error(`${zipPath} is not a valid zip archive`);
  }

  let diskNumber = buffer.readUInt16LE(eocdOffset + 4);
  let cdStartDisk = buffer.readUInt16LE(eocdOffset + 6);
  let totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  let cdSize = buffer.readUInt32LE(eocdOffset + 12);
  let cdOffset = buffer.readUInt32LE(eocdOffset + 16);

  if (
    totalEntries === 0xffff ||
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff
  ) {
    const locatorOffset = eocdOffset - 20;
    if (
      locatorOffset < 0 ||
      buffer.readUInt32LE(locatorOffset) !== ZIP64_LOCATOR_SIGNATURE
    ) {
      throw new Error(`${zipPath} has an invalid Zip64 directory`);
    }
    const zip64Offset = Number(buffer.readBigUInt64LE(locatorOffset + 8));
    if (
      !Number.isSafeInteger(zip64Offset) ||
      zip64Offset < 0 ||
      zip64Offset + 56 > locatorOffset ||
      buffer.readUInt32LE(zip64Offset) !== ZIP64_EOCD_SIGNATURE
    ) {
      throw new Error(`${zipPath} has an invalid Zip64 header`);
    }
    diskNumber = buffer.readUInt32LE(zip64Offset + 16);
    cdStartDisk = buffer.readUInt32LE(zip64Offset + 20);
    totalEntries = Number(buffer.readBigUInt64LE(zip64Offset + 32));
    cdSize = Number(buffer.readBigUInt64LE(zip64Offset + 40));
    cdOffset = Number(buffer.readBigUInt64LE(zip64Offset + 48));
  }

  if (diskNumber !== 0 || cdStartDisk !== 0) {
    throw new Error(`${zipPath} is a multi-disk archive and is not supported`);
  }
  if (
    !Number.isSafeInteger(totalEntries) ||
    totalEntries <= 0 ||
    totalEntries > MAX_ZIP_ENTRIES
  ) {
    throw new Error(`${zipPath} has an unexpected entry count`);
  }
  if (
    !Number.isSafeInteger(cdOffset) ||
    !Number.isSafeInteger(cdSize) ||
    cdOffset < 0 ||
    cdSize <= 0 ||
    cdOffset + cdSize > eocdOffset
  ) {
    throw new Error(`${zipPath} has a corrupted central directory`);
  }

  const entries = [];
  let cursor = cdOffset;
  let totalUncompressed = 0;
  const cdEnd = cdOffset + cdSize;
  for (let index = 0; index < totalEntries; index += 1) {
    if (cursor + 46 > cdEnd || buffer.readUInt32LE(cursor) !== CD_ENTRY_SIGNATURE) {
      throw new Error(`${zipPath} has a corrupted central directory entry`);
    }
    const compressed32 = buffer.readUInt32LE(cursor + 20);
    const uncompressed32 = buffer.readUInt32LE(cursor + 24);
    const nameLen = buffer.readUInt16LE(cursor + 28);
    const extraLen = buffer.readUInt16LE(cursor + 30);
    const commentLen = buffer.readUInt16LE(cursor + 32);
    const externalAttrs = buffer.readUInt32LE(cursor + 38);
    const localOffset32 = buffer.readUInt32LE(cursor + 42);
    const nameStart = cursor + 46;
    const extraStart = nameStart + nameLen;
    const nextCursor = extraStart + extraLen + commentLen;
    if (nextCursor > cdEnd) {
      throw new Error(`${zipPath} has a truncated entry header`);
    }

    const name = buffer.subarray(nameStart, extraStart).toString("utf8");
    const extra = buffer.subarray(extraStart, extraStart + extraLen);
    let uncompressedSize = uncompressed32;
    let compressedSize = compressed32;
    let localHeaderOffset = localOffset32;
    if (
      uncompressed32 === 0xffffffff ||
      compressed32 === 0xffffffff ||
      localOffset32 === 0xffffffff
    ) {
      const zip64 = readZip64Fields(
        extra,
        uncompressed32 === 0xffffffff,
        compressed32 === 0xffffffff,
        localOffset32 === 0xffffffff,
      );
      if (zip64.uncompressed !== null) uncompressedSize = zip64.uncompressed;
      if (zip64.compressed !== null) compressedSize = zip64.compressed;
      if (zip64.localOffset !== null) localHeaderOffset = zip64.localOffset;
    }

    // Verify the Local File Header matches the Central Directory name so a
    // polyglot zip cannot smuggle a traversal path past directory inspection.
    if (
      !Number.isSafeInteger(localHeaderOffset) ||
      localHeaderOffset < 0 ||
      localHeaderOffset + 30 > cdOffset ||
      buffer.readUInt32LE(localHeaderOffset) !== LOCAL_HEADER_SIGNATURE
    ) {
      throw new Error(`${zipPath} has a corrupted local file header`);
    }
    const localNameLen = buffer.readUInt16LE(localHeaderOffset + 26);
    if (localHeaderOffset + 30 + localNameLen > cdOffset) {
      throw new Error(`${zipPath} has a truncated local file header`);
    }
    const localName = buffer
      .subarray(localHeaderOffset + 30, localHeaderOffset + 30 + localNameLen)
      .toString("utf8");
    if (localName !== name) {
      throw new Error(
        `Mismatched local and central header entry name in ${zipPath}: ${name}`,
      );
    }
    totalUncompressed += uncompressedSize;
    if (totalUncompressed > MAX_UNCOMPRESSED_BYTES) {
      throw new Error(`${zipPath} exceeds the maximum allowed unpacked size`);
    }

    const unixType = (externalAttrs >>> 16) & 0o170000;
    const isSymlink = unixType === 0o120000;
    const isSpecial =
      unixType !== 0 &&
      unixType !== 0o100000 &&
      unixType !== 0o040000 &&
      unixType !== 0o120000;

    entries.push({
      name,
      isDirectory: name.endsWith("/") || unixType === 0o040000,
      isSymlink,
      isSpecial,
      compressedSize,
      uncompressedSize,
    });
    cursor = nextCursor;
  }
  return entries;
}

/**
 * Validates that a prebuilt app zip contains only regular files and directories
 * strictly inside `<appName>/` with no Zip-Slip traversal, symlinks, or
 * duplicate file entries.
 */
export function validateAppZip(zipPath, appName) {
  const entries = inspectZipEntries(zipPath);
  const seenFiles = new Set();
  const prefix = `${appName}/`;
  let hasInfoPlist = false;

  for (const entry of entries) {
    const { name } = entry;
    if (
      !name ||
      /[\p{Cc}\\]/u.test(name) ||
      name.startsWith("/") ||
      /^[A-Za-z]:/.test(name)
    ) {
      throw new Error(`Refusing unsafe entry path in ${zipPath}: ${name}`);
    }
    const trimmed = name.endsWith("/") ? name.slice(0, -1) : name;
    const segments = trimmed.split("/");
    if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
      throw new Error(`Refusing unsafe path traversal in ${zipPath}: ${name}`);
    }
    if (trimmed !== appName && !name.startsWith(prefix)) {
      throw new Error(`${zipPath} contains an unexpected entry outside ${appName}: ${name}`);
    }
    if (entry.isSymlink) {
      throw new Error(`Refusing symlink entry in ${zipPath}: ${name}`);
    }
    if (entry.isSpecial) {
      throw new Error(`Refusing special file entry in ${zipPath}: ${name}`);
    }
    if (!entry.isDirectory) {
      if (seenFiles.has(name)) {
        throw new Error(`Duplicate file entry in ${zipPath}: ${name}`);
      }
      seenFiles.add(name);
      if (name === `${prefix}Contents/Info.plist`) hasInfoPlist = true;
    }
  }
  if (!hasInfoPlist) {
    throw new Error(`${zipPath} does not hold ${appName}`);
  }
  return entries;
}

function assertExtractedTreeSafe(rootDir) {
  const rootStat = lstatSync(rootDir);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error(`Unpacked bundle is not a regular directory: ${rootDir}`);
  }
  const stack = [rootDir];
  while (stack.length) {
    const current = stack.pop();
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const fullPath = path.join(current, entry.name);
      const info = lstatSync(fullPath);
      if (info.isSymbolicLink()) {
        throw new Error(`Refusing unpacked symlink inside app bundle: ${entry.name}`);
      }
      if (info.isDirectory()) {
        stack.push(fullPath);
      } else if (!info.isFile()) {
        throw new Error(`Refusing non-regular file inside app bundle: ${entry.name}`);
      }
    }
  }
}

/**
 * Puts the app from the zip at appPath, in place of one that is there. It is
 * inspected before unpacking, unpacked beside the existing copy, audited on
 * disk, and swapped in with rollback if the rename fails, so a bad zip or full
 * disk leaves the old app intact. Throws on any failure.
 */
export function installApp({ zipPath, appPath }) {
  const appName = path.basename(appPath);
  validateAppZip(zipPath, appName);

  let existingStat = null;
  try {
    existingStat = lstatSync(appPath);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  if (existingStat?.isSymbolicLink()) {
    throw new Error(`Refusing to overwrite symlink at ${appPath}`);
  }

  const folder = path.dirname(appPath);
  mkdirSync(folder, { recursive: true });
  const unpacked = mkdtempSync(path.join(folder, ".ai-usage-hub-"));
  try {
    // ditto preserves the ad-hoc code signature; the zip contains the .app as
    // its single top-level entry.
    execFileSync("/usr/bin/ditto", ["-x", "-k", zipPath, unpacked], {
      stdio: ["ignore", "inherit", "inherit"],
    });
    const newApp = path.join(unpacked, appName);
    assertExtractedTreeSafe(newApp);
    if (!readAppVersion(newApp)) {
      throw new Error(`${zipPath} does not hold ${appName}`);
    }
    const backup = path.join(unpacked, ".previous.app");
    let movedPrevious = false;
    if (existingStat) {
      renameSync(appPath, backup);
      movedPrevious = true;
    }
    try {
      renameSync(newApp, appPath);
    } catch (error) {
      if (movedPrevious) {
        try {
          renameSync(backup, appPath);
        } catch {
          // Best-effort restore before rethrowing the original error.
        }
      }
      throw error;
    }
  } finally {
    rmSync(unpacked, { recursive: true, force: true });
  }
}
