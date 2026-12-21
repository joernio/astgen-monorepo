import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"

/**
 * Locates the native TypeScript 7 compiler (`tsc`) that `TscUtils` talks to.
 *
 * Running from source, the executable comes straight from `node_modules`. In a compiled binary it
 * is embedded as an asset directory (`<binary>/tsc7`, see scripts/build-binaries.ts), but the
 * operating system cannot execute a file from the embedded filesystem. It is therefore copied once
 * into a per-user cache directory, and later invocations reuse that copy.
 */

export const TSC_EXE: string = process.platform === "win32" ? "tsc.exe" : "tsc"

/** Written by scripts/build-binaries.ts next to the embedded executable. */
export const MANIFEST_FILE = "manifest.json"

const READY_FILE = ".ready"
const STAGING_PREFIX = "tmp-"
/** Staging directories older than this belong to a process that was killed mid-copy. */
const STALE_STAGING_MS = 60 * 60 * 1000

export interface TscManifest {
    version: string
    /** Size in bytes of the embedded executable, used to detect a truncated copy. */
    exeSize: number
}

export function resolveTscExe(): string {
    if (!Bun.isStandaloneExecutable) {
        return path.join(import.meta.dir, "..", "node_modules", "@typescript",
            `typescript-${process.platform}-${process.arch}`, "lib", TSC_EXE)
    }
    const embeddedDir = path.join(import.meta.dir, "tsc7")
    try {
        return ensureExtracted(embeddedDir, defaultCacheRoot())
    } catch (primary) {
        // A read-only home directory (containers, sandboxes) must not disable type extraction.
        // The fallback is subject to the same ownership checks, so a directory planted by another
        // user is refused rather than used.
        try {
            return ensureExtracted(embeddedDir, fallbackCacheRoot())
        } catch {
            throw primary
        }
    }
}

/**
 * Per-user cache location. A fixed path in a shared directory such as `/tmp` would let another
 * local user plant an executable that this process would later run, so the cache lives under the
 * user's own cache directory and is checked for ownership before every use. Relative values of the
 * environment variables are ignored: they would resolve inside the project being scanned.
 */
export function defaultCacheRoot(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string {
    const absolute = (value: string | undefined): string | undefined =>
        value && path.isAbsolute(value) ? value : undefined
    let base: string
    if (absolute(env.XDG_CACHE_HOME)) base = env.XDG_CACHE_HOME as string
    else if (process.platform === "win32" && absolute(env.LOCALAPPDATA)) base = env.LOCALAPPDATA as string
    else if (process.platform === "darwin") base = path.join(home, "Library", "Caches")
    else base = path.join(home, ".cache")
    return path.join(base, "astgen")
}

export function fallbackCacheRoot(): string {
    const uid = typeof process.getuid === "function" ? process.getuid() : os.userInfo().username
    return path.join(os.tmpdir(), `astgen-${uid}`)
}

/**
 * Copies the embedded compiler into `<cacheRoot>/tsc-<version>` unless a complete copy is already
 * there, and returns the path of the executable.
 *
 * Concurrent invocations are safe: files are copied into a private staging directory that is
 * published with an atomic rename, so nobody ever sees a half-written cache.
 */
export function ensureExtracted(embeddedDir: string, cacheRoot: string): string {
    const manifest: TscManifest = JSON.parse(fs.readFileSync(path.join(embeddedDir, MANIFEST_FILE), "utf8"))
    const cacheDir = path.join(cacheRoot, `tsc-${manifest.version}`)
    const exe = path.join(cacheDir, TSC_EXE)

    fs.mkdirSync(cacheRoot, {recursive: true, mode: 0o700})
    assertOwnedByCurrentUser(cacheRoot)
    if (isCompleteCache(cacheDir, manifest)) return exe

    removeStaleStagingDirs(cacheRoot)
    // An incomplete directory must not be reused; remove it so the rename below can succeed.
    // Refuse to touch a directory we do not own.
    if (fs.existsSync(cacheDir)) {
        assertOwnedByCurrentUser(cacheDir)
        removeDir(cacheDir)
    }

    const staging = fs.mkdtempSync(path.join(cacheRoot, STAGING_PREFIX))
    try {
        for (const entry of fs.readdirSync(embeddedDir)) {
            if (entry === MANIFEST_FILE) continue
            fs.copyFileSync(path.join(embeddedDir, entry), path.join(staging, entry))
        }
        fs.chmodSync(path.join(staging, TSC_EXE), 0o755)
        fs.writeFileSync(path.join(staging, READY_FILE), "")
        try {
            renameWithRetry(staging, cacheDir)
        } catch (err) {
            // Another process published first; its copy is as good as ours.
            if (!isCompleteCache(cacheDir, manifest)) throw err
        }
    } finally {
        removeDir(staging)
    }
    return exe
}

function isCompleteCache(cacheDir: string, manifest: TscManifest): boolean {
    let stat: fs.Stats
    try {
        stat = fs.lstatSync(cacheDir)
    } catch {
        return false
    }
    if (!stat.isDirectory()) return false
    assertOwnedByCurrentUser(cacheDir)
    try {
        return fs.existsSync(path.join(cacheDir, READY_FILE))
            && fs.statSync(path.join(cacheDir, TSC_EXE)).size === manifest.exeSize
    } catch {
        return false
    }
}

/**
 * Throws unless `dir` is a real directory owned by the current user that no other user can write
 * to. Windows has no POSIX owner or mode bits; per-user directories under `%LOCALAPPDATA%` are
 * protected by their ACLs instead.
 */
function assertOwnedByCurrentUser(dir: string): void {
    if (process.platform === "win32" || typeof process.getuid !== "function") return
    const stat = fs.lstatSync(dir)
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
        throw new Error(`Refusing to use ${dir}: not a regular directory`)
    }
    if (stat.uid !== process.getuid()) {
        throw new Error(`Refusing to use ${dir}: owned by another user`)
    }
    if ((stat.mode & 0o022) !== 0) {
        throw new Error(`Refusing to use ${dir}: writable by other users`)
    }
}

function removeStaleStagingDirs(cacheRoot: string): void {
    const cutoff = Date.now() - STALE_STAGING_MS
    try {
        for (const entry of fs.readdirSync(cacheRoot)) {
            if (!entry.startsWith(STAGING_PREFIX)) continue
            const dir = path.join(cacheRoot, entry)
            if (fs.lstatSync(dir).mtimeMs < cutoff) removeDir(dir)
        }
    } catch {
        // best effort: a leftover directory only costs disk space
    }
}

function removeDir(dir: string): void {
    // Antivirus scanners and a still-running executable can hold files briefly on Windows.
    fs.rmSync(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 100})
}

function renameWithRetry(from: string, to: string): void {
    const attempts = 5
    for (let i = 1; ; i++) {
        try {
            fs.renameSync(from, to)
            return
        } catch (err) {
            const code = (err as NodeJS.ErrnoException).code
            if (i >= attempts || (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES")) throw err
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100 * i)
        }
    }
}
