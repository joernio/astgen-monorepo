import * as fs from "node:fs"
import * as path from "node:path"

import {
    defaultCacheRoot,
    ensureExtracted,
    fallbackCacheRoot,
    MANIFEST_FILE,
    TSC_EXE,
} from "../src/TscRuntime"
import {withTmpDir} from "./helpers"

const isPosix = process.platform !== "win32"
const EXE_CONTENT = "#!/bin/sh\nexit 0\n"

function makeEmbeddedDir(root: string, version = "9.9.9"): string {
    const dir = path.join(root, "embedded")
    fs.mkdirSync(dir)
    fs.writeFileSync(path.join(dir, TSC_EXE), EXE_CONTENT)
    fs.writeFileSync(path.join(dir, "lib.d.ts"), "// lib")
    fs.writeFileSync(path.join(dir, MANIFEST_FILE), JSON.stringify({version, exeSize: EXE_CONTENT.length}))
    return dir
}

describe("ensureExtracted", () => {
    it("copies the embedded compiler into a versioned cache directory", async () => {
        await withTmpDir(async (tmp) => {
            const embedded = makeEmbeddedDir(tmp)
            const cacheRoot = path.join(tmp, "cache")
            const exe = ensureExtracted(embedded, cacheRoot)

            expect(exe).toBe(path.join(cacheRoot, "tsc-9.9.9", TSC_EXE))
            expect(fs.readFileSync(exe, "utf8")).toBe(EXE_CONTENT)
            expect(fs.existsSync(path.join(cacheRoot, "tsc-9.9.9", "lib.d.ts"))).toBe(true)
            expect(fs.existsSync(path.join(cacheRoot, "tsc-9.9.9", MANIFEST_FILE))).toBe(false)
            if (isPosix) expect(fs.statSync(exe).mode & 0o111).not.toBe(0)
            expect(fs.readdirSync(cacheRoot)).toEqual(["tsc-9.9.9"])
        })
    })

    it("reuses a complete cache instead of copying again", async () => {
        await withTmpDir(async (tmp) => {
            const embedded = makeEmbeddedDir(tmp)
            const cacheRoot = path.join(tmp, "cache")
            const exe = ensureExtracted(embedded, cacheRoot)
            // A re-extraction would recreate the directory and lose this marker.
            const marker = path.join(path.dirname(exe), "marker")
            fs.writeFileSync(marker, "")

            expect(ensureExtracted(embedded, cacheRoot)).toBe(exe)
            expect(fs.existsSync(marker)).toBe(true)
        })
    })

    it("replaces a truncated copy", async () => {
        await withTmpDir(async (tmp) => {
            const embedded = makeEmbeddedDir(tmp)
            const cacheRoot = path.join(tmp, "cache")
            const exe = ensureExtracted(embedded, cacheRoot)
            fs.writeFileSync(exe, "#!/bin/sh")

            ensureExtracted(embedded, cacheRoot)
            expect(fs.readFileSync(exe, "utf8")).toBe(EXE_CONTENT)
        })
    })

    it("replaces a copy that was never marked ready", async () => {
        await withTmpDir(async (tmp) => {
            const embedded = makeEmbeddedDir(tmp)
            const cacheRoot = path.join(tmp, "cache")
            const exe = ensureExtracted(embedded, cacheRoot)
            fs.rmSync(path.join(path.dirname(exe), ".ready"))
            fs.writeFileSync(path.join(path.dirname(exe), "leftover"), "")

            ensureExtracted(embedded, cacheRoot)
            expect(fs.existsSync(path.join(path.dirname(exe), ".ready"))).toBe(true)
            expect(fs.existsSync(path.join(path.dirname(exe), "leftover"))).toBe(false)
        })
    })

    it("keeps different versions side by side", async () => {
        await withTmpDir(async (tmp) => {
            const cacheRoot = path.join(tmp, "cache")
            const a = ensureExtracted(makeEmbeddedDir(tmp, "1.0.0"), cacheRoot)
            fs.rmSync(path.join(tmp, "embedded"), {recursive: true})
            const b = ensureExtracted(makeEmbeddedDir(tmp, "2.0.0"), cacheRoot)
            expect(a).not.toBe(b)
            expect(fs.existsSync(a) && fs.existsSync(b)).toBe(true)
        })
    })

    it("removes staging directories of killed processes but keeps recent ones", async () => {
        await withTmpDir(async (tmp) => {
            const embedded = makeEmbeddedDir(tmp)
            const cacheRoot = path.join(tmp, "cache")
            fs.mkdirSync(cacheRoot)
            const stale = path.join(cacheRoot, "tmp-stale")
            const recent = path.join(cacheRoot, "tmp-recent")
            fs.mkdirSync(stale)
            fs.mkdirSync(recent)
            const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000)
            fs.utimesSync(stale, twoHoursAgo, twoHoursAgo)

            ensureExtracted(embedded, cacheRoot)
            expect(fs.existsSync(stale)).toBe(false)
            expect(fs.existsSync(recent)).toBe(true)
        })
    })

    it("is safe when many separate processes start at once", async () => {
        await withTmpDir(async (tmp) => {
            const embedded = makeEmbeddedDir(tmp)
            const cacheRoot = path.join(tmp, "cache")
            const runtime = path.join(import.meta.dir, "..", "src", "TscRuntime.ts")
            const script = `
                import {ensureExtracted} from ${JSON.stringify(runtime)}
                console.log(ensureExtracted(process.env.EMBEDDED!, process.env.CACHE_ROOT!))
            `
            const procs = Array.from({length: 8}, () => Bun.spawn([process.execPath, "-e", script], {
                env: {...process.env, EMBEDDED: embedded, CACHE_ROOT: cacheRoot},
                stdout: "pipe",
                stderr: "pipe",
            }))
            const results = await Promise.all(procs.map(async (p) => ({
                code: await p.exited,
                out: (await new Response(p.stdout).text()).trim(),
                err: await new Response(p.stderr).text(),
            })))

            for (const r of results) expect({code: r.code, err: r.err}).toEqual({code: 0, err: ""})
            expect(new Set(results.map((r) => r.out)).size).toBe(1)
            expect(fs.readFileSync(results[0].out, "utf8")).toBe(EXE_CONTENT)
            expect(fs.readdirSync(cacheRoot)).toEqual(["tsc-9.9.9"])
        })
    }, 60000)

    it.skipIf(!isPosix)("refuses a cache directory that other users can write to", async () => {
        await withTmpDir(async (tmp) => {
            const embedded = makeEmbeddedDir(tmp)
            const cacheRoot = path.join(tmp, "cache")
            const exe = ensureExtracted(embedded, cacheRoot)
            fs.chmodSync(path.dirname(exe), 0o777)

            expect(() => ensureExtracted(embedded, cacheRoot)).toThrow("writable by other users")
        })
    })

    it.skipIf(!isPosix)("refuses a cache root that other users can write to", async () => {
        await withTmpDir(async (tmp) => {
            const embedded = makeEmbeddedDir(tmp)
            const cacheRoot = path.join(tmp, "cache")
            fs.mkdirSync(cacheRoot)
            fs.chmodSync(cacheRoot, 0o777)

            expect(() => ensureExtracted(embedded, cacheRoot)).toThrow("writable by other users")
        })
    })

    it.skipIf(!isPosix)("refuses a symlink in place of the versioned directory", async () => {
        await withTmpDir(async (tmp) => {
            const embedded = makeEmbeddedDir(tmp)
            const cacheRoot = path.join(tmp, "cache")
            const elsewhere = path.join(tmp, "elsewhere")
            fs.mkdirSync(cacheRoot)
            fs.mkdirSync(elsewhere)
            fs.symlinkSync(elsewhere, path.join(cacheRoot, "tsc-9.9.9"))

            expect(() => ensureExtracted(embedded, cacheRoot)).toThrow("not a regular directory")
            expect(fs.readdirSync(elsewhere)).toEqual([])
        })
    })
})

describe("cache locations", () => {
    it("honours an absolute XDG_CACHE_HOME", () => {
        const base = path.resolve(path.sep, "xdg-cache")
        expect(defaultCacheRoot({XDG_CACHE_HOME: base}, "/home/u")).toBe(path.join(base, "astgen"))
    })

    it("ignores a relative XDG_CACHE_HOME, which would resolve inside the scanned project", () => {
        const root = defaultCacheRoot({XDG_CACHE_HOME: "relative/dir"}, path.resolve(path.sep, "home", "u"))
        expect(path.isAbsolute(root)).toBe(true)
        expect(root).not.toContain("relative")
    })

    it("falls back to a per-user directory name outside the home directory", () => {
        expect(path.basename(fallbackCacheRoot())).toMatch(/^astgen-.+/)
    })
})
