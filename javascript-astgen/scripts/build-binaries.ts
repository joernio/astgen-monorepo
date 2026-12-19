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

// TscUtils.ts points tsc's default-lib resolution at an embedded copy of
// `typescript/lib` (see the `assets` entry below) because the build machine's
// `node_modules/typescript/lib` path baked in by Bun at compile time does not
// exist on whatever machine eventually runs the compiled binary. Stage only
// the `lib.*.d.ts` runtime-library files (~4 MB) into a scratch directory
// rather than embedding the package's `lib/` wholesale (~23 MB, mostly the
// typescript.js/tsc.js compiler bundles, which are already pulled in through
// the normal import graph). The staged directory keeps the `lib` basename so
// it lands at the same embedded path (`<binary>/lib`) that TscUtils.ts reads.
const tsLibSrcDir = path.join(import.meta.dir, "..", "node_modules", "typescript", "lib")
// The scratch directory lives outside the project: with `aot`, an asset directory below the
// project root makes the compiled binary fail to find its worker entrypoint at run time.
const stagedAssetsDir = fs.mkdtempSync(path.join(os.tmpdir(), "astgen-tslib-"))
const stagedLibDir = path.join(stagedAssetsDir, "lib")
fs.mkdirSync(stagedLibDir, {recursive: true})
for (const entry of fs.readdirSync(tsLibSrcDir)) {
    if (entry.startsWith("lib.") && entry.endsWith(".d.ts")) {
        fs.copyFileSync(path.join(tsLibSrcDir, entry), path.join(stagedLibDir, entry))
    }
}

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
    compile: {target, outfile, assets: [stagedLibDir], aot: true, trim: true},
    minify: true,
})
fs.rmSync(stagedAssetsDir, {recursive: true, force: true})
if (!result.success) {
    const logs = result.logs.map(l => l.message).join("\n")
    console.error(`${target}: build failed\n${logs}`)
    process.exit(1)
}
console.log(`  ✓ ${outfile}${target.startsWith("bun-windows") ? ".exe" : ""}`)
