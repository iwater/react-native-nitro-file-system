# Node.js FS Compatibility Audit

This document tracks the compatibility of `react-native-nitro-file-system` with the standard Node.js `fs` API (target: Node.js 22 semantics).

> Last updated: 2026-12-22. Source baseline: commits through `3852df5` (`FileHandle`, `openAsBlob`, full Node.js 22 `glob` matcher + `promises.constants`/`glob`/`watch`, `cp` `mode`/`filter`/`excludePatterns`, `hashFile` `sha224`/`sha384`, true nanosecond `BigIntStats`, web fallback parity and `promises.open` type alignment, Android SAF tree `mkdir`/`rmdir`/`rename`, `Dir` / `Dirent` / `StatFs` / `StatWatcher` / `FSWatcher` alignment, and Node-style errors).

## Summary

*   **Overall Status**: Core Node.js `fs` API implemented with Node-shaped errors and validation; remaining caveats are listed below.
*   **Core I/O**: Implemented (`open`, `read`, `write`, `close`, `fsync`, `fdatasync`, `truncate`, `ftruncate`, `readv`, `writev`, `openAsBlob`)
*   **FileHandle**: Implemented (`fs.promises.open()` returns `FileHandle`; `fs.open()` still returns a numeric fd)
*   **Metadata**: Implemented (`stat`, `lstat`, `fstat`, `access`, `utimes`, `futimes`, `lutimes`) - includes `bigint` option
*   **Disk Space**: Implemented (`statfs`, `statfsSync`, `fs.promises.statfs`) - includes `bigint` option and computed byte fields
*   **Directories**: Implemented (`mkdir`, `rmdir`, `readdir`, `rm`, `mkdtemp`, `opendir`, `cp`) - `Dir` / `Dirent` aligned
*   **Glob**: Implemented (`glob`, `globSync`, `fs.promises.glob` support `*`, `**`, `?`, `{a,b}` / `{1..5}` / `{a..z}` brace expansion, `[abc]` / `[!a-z]` / POSIX character classes, escapes, extglobs `?()`, `*()`, `+()`, `@()`, `!()`, default dotfile skipping, deduplication, `cwd`, `exclude` (function or glob `string[]`), `withFileTypes`, `followSymlinks`; `promises.glob` streams via `opendir`)
*   **Permissions**: Implemented (`chmod`, `fchmod`, `lchmod`, `chown`, `fchown`, `lchown`)
*   **Links**: Implemented (`link`, `symlink`, `readlink`, `realpath`, plus `realpath.native` aliases)
*   **File Hashing**: Implemented extension (`hashFileSync`, `fs.promises.hashFile`) - algorithms: `md5`, `sha1`, `sha224`, `sha256`, `sha384`, `sha512`
*   **Streams**: Implemented (`createReadStream`, `createWriteStream`, `ReadStream`, `WriteStream`; aliases `FileReadStream`, `FileWriteStream`)
*   **Watching**: Implemented (`watch`, `watchFile` returning `StatWatcher`, `unwatchFile`)
*   **Promises API**: Implemented (`fs.promises.*` main set including `constants`, `glob`, `watch`)
*   **Errors & Validation**: Aligned with Node.js (`code`, `errno`, `syscall`, `path`, optional `dest`)

### Known Gaps / Caveats

*   Web fallback (`index.web.ts`) matches native export keys (`named`, `default`, and `promises`) and `promises.open` return type (`Promise<FileHandle>`), though it remains a rejecting stub on web.
*   Android `content://`: general virtual-resource directory and permission operations (`mkdir`, `rmdir`, `rename`, `chmod`) are unsupported. SAF tree URIs returned by `pickDirectory` support `readdir`, `stat`, `mkdir`, `rmdir` (empty directories only), and same-tree `rename` (same-directory rename and API 24+ same-tree move).

## API Compatibility Matrix

| API | Status | Notes |
| :--- | :--- | :--- |
| **Constants** | | |
| `fs.constants` | ✅ Implemented | Platform-native `O_*` values from the host OS plus POSIX mode/access constants; keys missing on a platform are omitted like Node. |
| **Classes** | | |
| `Stats` | ✅ Implemented | Includes `atime` / `mtime` / `ctime` / `birthtime` `Date`s; Date fields rounded to the millisecond like Node. |
| `BigIntStats` | ✅ Implemented | Returned when `{ bigint: true }`; Date fields truncated like Node; `atimeNs` / `mtimeNs` / `ctimeNs` / `birthtimeNs` use native second + nanosecond fields, with millisecond fallback when unavailable. |
| `StatFs` | ✅ Implemented | Node fields plus non-enumerable computed `totalBytes` / `availableBytes` / `freeBytes`. |
| `Dirent` | ✅ Implemented | `name`, `parentPath`, `path`, and `isFile()` / `isDirectory()` / `isSymbolicLink()` / `isBlockDevice()` / `isCharacterDevice()` / `isFIFO()` / `isSocket()`. |
| `Dir` | ✅ Implemented | `path`, `read` / `readSync`, `close` / `closeSync`, `entries()`, async iteration; closed dir throws `ERR_DIR_CLOSED`. |
| `FileHandle` | ✅ Implemented | Returned by `fs.promises.open`; full method set listed below. |
| `StatWatcher` | ✅ Implemented | Returned by `watchFile`; `ref()` / `unref()` no-op compatible. |
| `FSWatcher` | ✅ Implemented | `watch()` returns an instance; exported at runtime on both native and web. |
| **File Handling** | | |
| `fs.open(path[, flags[, mode]], callback)` | ✅ Implemented | Supports flags/mode; async via `setImmediate`. |
| `fs.openSync(...)` | ✅ Implemented | |
| `fs.close(fd[, callback])` / `closeSync` | ✅ Implemented | Validates fd; invalid/closed fd gives `EBADF`. |
| `fs.read(fd, buffer, offset, length, position, callback)` | ✅ Implemented | All Node overloads: `read(fd, cb)`, `read(fd, options, cb)`, buffer forms. |
| `fs.readSync(...)` | ✅ Implemented | Supports options object. |
| `fs.write(fd, buffer[, offset[, length[, position]]], callback)` | ✅ Implemented | Buffer, options, and string overloads with encoding. |
| `fs.writeSync(...)` | ✅ Implemented | Buffer, options, and string overloads with encoding. |
| `fs.readFile` / `readFileSync` | ✅ Implemented | Supports encoding and flag options. |
| `fs.writeFile` / `writeFileSync` | ✅ Implemented | Supports encoding/mode/flag options. |
| `fs.appendFile` / `appendFileSync` | ✅ Implemented | Supports fd, path, and encoding/options. |
| `fs.truncate` / `truncateSync` | ✅ Implemented | |
| `fs.ftruncate` / `ftruncateSync` | ✅ Implemented | |
| `fs.fsync` / `fsyncSync` | ✅ Implemented | |
| `fs.fdatasync` / `fdatasyncSync` | ✅ Implemented | Mapped to `fsync`. |
| `fs.exists` / `existsSync` | ✅ Implemented | `exists` supports `util.promisify.custom`. |
| `fs.readv` / `readvSync` | ✅ Implemented | Supports position and callback/promise forms. |
| `fs.writev` / `writevSync` | ✅ Implemented | Supports position and callback/promise forms. |
| `fs.openAsBlob(path[, options])` | ✅ Implemented | Reads via `fs.promises.readFile` and wraps in global `Blob`. |
| **FileHandle Methods** | | |
| `filehandle.read` / `readv` | ✅ Implemented | Buffer/options overloads; returns `{ bytesRead, buffer }` / `{ bytesRead, buffers }`. |
| `filehandle.write` / `writev` | ✅ Implemented | Buffer/string/options overloads. |
| `filehandle.readFile` / `writeFile` / `appendFile` | ✅ Implemented | Encoding validation included. |
| `filehandle.createReadStream` / `createWriteStream` | ✅ Implemented | `autoClose` defaults to `false` on FileHandle streams like Node. |
| `filehandle.readLines` | ✅ Implemented | Async line iterator. |
| `filehandle.readableWebStream` | ✅ Implemented | Requires global `ReadableStream`. |
| `filehandle.stat` / `truncate` / `utimes` | ✅ Implemented | `stat` supports `{ bigint: true }`. |
| `filehandle.chmod` / `chown` | ✅ Implemented | Uses `fchmod` / `fchown`. |
| `filehandle.sync` / `datasync` | ✅ Implemented | `datasync` maps to `fdatasync` -> `fsync`. |
| `filehandle.close` / `fd` / `Symbol.asyncDispose` | ✅ Implemented | Closed handle rejects with `EBADF`; `fd` returns `-1` after close. |
| **Directories** | | |
| `fs.mkdir(path[, options], callback)` / `mkdirSync` | ✅ Implemented | `recursive` and `mode`; recursive form returns first created path. |
| `fs.rmdir(path[, options], callback)` / `rmdirSync` | ✅ Implemented | Supports `{ recursive, maxRetries, retryDelay }`. |
| `fs.readdir(path[, options], callback)` / `readdirSync` | ✅ Implemented | Returns `string[]` or `Dirent[]` with `withFileTypes`. |
| `fs.rm(path[, options], callback)` / `rmSync` | ✅ Implemented | Supports `{ recursive, force }`; other options are accepted/ignored. |
| `fs.mkdtemp` / `mkdtempSync` | ✅ Implemented | |
| `fs.opendir` / `opendirSync` | ✅ Implemented | Returns `Dir`; ENOENT formatted like Node. |
| `fs.cp` / `cpSync` | ✅ Implemented | `recursive`, `force`, `dereference`, `errorOnExist`, `preserveTimestamps`, `filter` (sync callback in `cpSync`, async callback in `cp` / `promises.cp`), `mode` (`COPYFILE_EXCL` / `COPYFILE_FICLONE` / `COPYFILE_FICLONE_FORCE`); native extension `excludePatterns`. |
| `fs.glob` / `globSync` / `fs.promises.glob` | ✅ Implemented | Supports `*`, `**`, `?`, `{a,b}` / `{1..5}` / `{a..z}`, `[abc]` / `[!a-z]` / POSIX character classes, escapes, extglobs (`?()`, `*()`, `+()`, `@()`, `!()`), dotfile skipping by default, deduplication; options `cwd`, `exclude` (function or glob `string[]`), `withFileTypes`, `followSymlinks`; `promises.glob` streams via `opendir`; `GlobOptions` type exported. |
| **Metadata** | | |
| `fs.stat` / `statSync` | ✅ Implemented | `{ bigint: true }` returns `BigIntStats`. |
| `fs.lstat` / `lstatSync` | ✅ Implemented | Includes `bigint` option. |
| `fs.fstat` / `fstatSync` | ✅ Implemented | Validates fd; includes `bigint` option. |
| `fs.access` / `accessSync` | ✅ Implemented | Mode validation matches Node. |
| `fs.statfs` / `statfsSync` | ✅ Implemented | `{ bigint: true }` returns `BigIntStatFs`. |
| `fs.utimes` / `utimesSync` | ✅ Implemented | Accepts strings/numbers/`Date`. |
| `fs.futimes` / `futimesSync` | ✅ Implemented | Validates fd. |
| `fs.lutimes` / `lutimesSync` | ✅ Implemented | Does not follow symlinks. |
| **Permissions** | | |
| `fs.chmod` / `chmodSync` | ✅ Implemented | |
| `fs.fchmod` / `fchmodSync` | ✅ Implemented | |
| `fs.lchmod` / `lchmodSync` | ✅ Implemented | Native `lchmod` (platform dependent). |
| `fs.chown` / `chownSync` | ✅ Implemented | Numeric uid/gid validation. |
| `fs.fchown` / `fchownSync` | ✅ Implemented | |
| `fs.lchown` / `lchownSync` | ✅ Implemented | Native `lchown`. |
| **Links** | | |
| `fs.link` / `linkSync` | ✅ Implemented | Two-path error shape includes `dest`. |
| `fs.symlink` / `symlinkSync` | ✅ Implemented | Optional type. |
| `fs.readlink` / `readlinkSync` | ✅ Implemented | Encoding/options supported. |
| `fs.realpath` / `realpathSync` | ✅ Implemented | `realpath.native` / `realpathSync.native` aliases present. |
| **Files** | | |
| `fs.unlink` / `unlinkSync` | ✅ Implemented | |
| `fs.rename` / `renameSync` | ✅ Implemented | |
| `fs.copyFile` / `copyFileSync` | ✅ Implemented | `COPYFILE_EXCL` throws `EEXIST`. |
| **Watching** | | |
| `fs.watch(path[, options][, listener])` | ✅ Implemented | Returns `FSWatcher`; emits `change` with event type and filename. |
| `fs.watchFile(filename[, options], listener)` | ✅ Implemented | Polling-based; returns `StatWatcher`. |
| `fs.unwatchFile(filename[, listener])` | ✅ Implemented | |
| **Streams** | | |
| `fs.createReadStream` / `fs.createWriteStream` | ✅ Implemented | `ReadStream` / `WriteStream` with options validation; aliases `FileReadStream` / `FileWriteStream`. |
| **Promises API** | | |
| `fs.promises.open` | ✅ Implemented | Resolves to `FileHandle`. |
| `fs.promises.readFile` / `writeFile` / `appendFile` | ✅ Implemented | |
| `fs.promises.mkdir` / `rmdir` / `rm` / `mkdtemp` | ✅ Implemented | |
| `fs.promises.readdir` / `opendir` | ✅ Implemented | `opendir` resolves to `Dir`. |
| `fs.promises.copyFile` / `cp` / `rename` / `unlink` | ✅ Implemented | |
| `fs.promises.stat` / `lstat` / `access` | ✅ Implemented | |
| `fs.promises.statfs` / `hashFile` | ✅ Implemented | Extension APIs on `fs.promises`. |
| `fs.promises.chmod` / `fchmod` / `lchmod` | ✅ Implemented | |
| `fs.promises.chown` / `fchown` / `lchown` | ✅ Implemented | |
| `fs.promises.utimes` / `futimes` / `lutimes` | ✅ Implemented | |
| `fs.promises.link` / `symlink` / `readlink` / `realpath` | ✅ Implemented | |
| `fs.promises.truncate` / `ftruncate` / `fsync` | ✅ Implemented | |
| `fs.promises.read` / `write` / `close` | ✅ Implemented | fd-based helpers in addition to `FileHandle`. |
| `fs.promises.constants` | ✅ Implemented | Re-exports top-level `fs.constants`. |
| `fs.promises.glob` | ✅ Implemented | Streaming `AsyncGenerator` backed by `opendir`; supports paths or `Dirent`s. |
| `fs.promises.watch` | ✅ Implemented | Returns an `AsyncGenerator` with `AbortSignal` support. |
| **Errors & Validation** | | |
| Error fields | ✅ Implemented | Native failures expose `{ code, errno, syscall, path, dest? }` with Node/uv-style messages. |
| Argument validation | ✅ Implemented | Node 22-style type/range validation (`ERR_INVALID_ARG_TYPE`, `ERR_INVALID_ARG_VALUE`, `ERR_OUT_OF_RANGE`, `EBADF`, etc.). |

## Platform & Extension APIs

These are library-specific capabilities beyond Node.js `fs`:

| API | Status | Notes |
| :--- | :--- | :--- |
| `Paths` | ✅ Implemented | Cross-platform cache/document/temp/download/pictures/library/external paths plus URI variants and `availableDiskSpace` / `totalDiskSpace` getters. |
| URI helpers | ✅ Implemented | `toFileUri`, `normalizePath`, `toPlatformAssetUri`, `getBundleAssetUri`, `bundleUri`. |
| Android `content://` | ✅ Implemented | Read/write/open/stat/lstat/access/hashFile/unlink/rm/copyFile; SAF tree URIs support `readdir`, `stat`, `mkdir`, `rmdir` (empty directories only), and same-tree `rename` (same-directory rename and API 24+ same-tree move). General content URIs do not support `mkdir`/`rmdir`/`rename`/`chmod`. |
| Android & iOS `asset://` | ✅ Implemented | Read-only access, `readdir`, `cp`, `copyFile`, `hashFile`, `realpath`, and stream/open support where listed in README. |
| iOS `bookmark://` | ✅ Implemented | `getBookmark`, `resolveBookmark`, persistent security-scoped access. |
| Native picker | ✅ Implemented | `pickFiles`, `pickDirectory` with persistent permissions / bookmarks and `mode: 'open' | 'import'`. |
| `rnfs-compat` | ✅ Implemented | Drop-in `react-native-fs` compatibility subpath. |
| Web fallback | ✅ Aligned | Export keys match native (`named`, `default`, `promises`); `Paths` defaults to `''` and disk space getters return `0`. |

## Recent Alignment Notes

*   `fs.openSync(path, flags)` maps Node flag strings (`r`, `r+`, `w`, `wx`, `a`, `ax`, `as`, `a+`, etc.) using platform-native open flags; `fs.constants.O_*` keys come from the host OS.
*   `fs.mkdirSync(..., { recursive: true })` returns the first created directory path (or `undefined` when it already exists), matching Node.
*   `fs.copyFileSync` with `COPYFILE_EXCL` throws `EEXIST` when the destination exists.
*   `fs.opendirSync` formats missing paths as `ENOENT: no such file or directory, opendir '<path>'`.
*   `Dir` state is isolated via internal `WeakMap`; `Dir.readSync` populates `Dirent` mode via `lstat`, and closed directories throw `ERR_DIR_CLOSED`.
*   `Dirent` constructor accepts `(name, type, path)` and maps libuv `UV_DIRENT_*` values to mode bitmasks; `Dirent.prototype.is*` methods work on plain objects with a `mode`.
*   `Stats` Date fields round sub-millisecond timestamps to the nearest millisecond, while `BigIntStats` truncates, matching Node.js behavior.
