#!/usr/bin/env bun

/**
 * Build the astgen binary for the platform this script runs on.
 * Outputs the binary to the project root; names match those expected by the
 * release workflow (astgen-linux-x64, astgen-linux-arm64, astgen-macos-x64,
 * astgen-macos-arm64, astgen-win-x64, astgen-win-arm64).
 *
 * The binary is compiled ahead of time (`aot`), which needs a target that
 * matches the build machine, so every release target is built on its own
 * runner. `trim` removes the Bun and Node.js APIs the program never calls.
 */

import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"

export {}

// TscUtils.ts runs the native TypeScript 7 compiler as a child process. A compiled binary cannot
// execute a file from its embedded filesystem, so the platform's `tsc` executable and the
// `lib.*.d.ts` files it needs next to it are embedded as an asset directory (`<binary>/tsc7`) and
// copied to a per-user cache directory on first use (see TscRuntime.ts).
// The package is picked by the host platform and architecture, which matches the `aot` rule that
// every target is built on its own runner. The scratch directory lives outside the project: with
// `aot`, an asset directory below the project root makes the compiled binary fail to find its
// worker entrypoint at run time.
const exeName = process.platform === "win32" ? "tsc.exe" : "tsc"
const tscPkgDir = path.join(import.meta.dir, "..", "node_modules", "@typescript",
    `typescript-${process.platform}-${process.arch}`)
const stagedAssetsDir = fs.mkdtempSync(path.join(os.tmpdir(), "astgen-tsc7-"))
const stagedTscDir = path.join(stagedAssetsDir, "tsc7")
fs.mkdirSync(stagedTscDir, {recursive: true})
for (const entry of fs.readdirSync(path.join(tscPkgDir, "lib"))) {
    if (entry === exeName || (entry.startsWith("lib.") && entry.endsWith(".d.ts"))) {
        fs.copyFileSync(path.join(tscPkgDir, "lib", entry), path.join(stagedTscDir, entry))
    }
}
// The manifest names the cache directory and lets TscRuntime.ts detect a truncated copy.
fs.writeFileSync(path.join(stagedTscDir, "manifest.json"), JSON.stringify({
    version: JSON.parse(fs.readFileSync(path.join(tscPkgDir, "package.json"), "utf8")).version,
    exeSize: fs.statSync(path.join(stagedTscDir, exeName)).size,
}))

const targets = {
    "linux-x64": {target: "bun-linux-x64", outfile: "./astgen-linux-x64"},
    "linux-arm64": {target: "bun-linux-arm64", outfile: "./astgen-linux-arm64"},
    "darwin-x64": {target: "bun-darwin-x64", outfile: "./astgen-macos-x64"},
    "darwin-arm64": {target: "bun-darwin-arm64", outfile: "./astgen-macos-arm64"},
    "win32-x64": {target: "bun-windows-x64", outfile: "./astgen-win-x64"},
    "win32-arm64": {target: "bun-windows-arm64", outfile: "./astgen-win-arm64"},
} as const

const host = targets[`${process.platform}-${process.arch}` as keyof typeof targets]
if (!host) {
    console.error(`Unsupported build platform: ${process.platform}-${process.arch}`)
    process.exit(1)
}
const {target, outfile} = host

console.log(`Building ${target}…`)

const result = await Bun.build({
    entrypoints: ["./src/astgen.ts", "./src/AstWorker.ts"],
    compile: {target, outfile, assets: [stagedTscDir], aot: true, trim: true},
    minify: true,
})
fs.rmSync(stagedAssetsDir, {recursive: true, force: true})
if (!result.success) {
    const logs = result.logs.map(l => l.message).join("\n")
    console.error(`${target}: build failed\n${logs}`)
    process.exit(1)
}
console.log(`  ✓ ${outfile}${target.startsWith("bun-windows") ? ".exe" : ""}`)
