#!/usr/bin/env bun

/**
 * Build the abapgen binary for the platform this script runs on.
 * Outputs the binary to the project root; names match those expected by the
 * release workflow (abapgen-linux-x64, abapgen-linux-arm64, abapgen-macos-x64,
 * abapgen-macos-arm64, abapgen-win-x64, abapgen-win-arm64).
 *
 * The binary is compiled ahead of time (`aot`), which needs a target that
 * matches the build machine, so every release target is built on its own
 * runner. `trim` removes the Bun and Node.js APIs the program never calls.
 */

export {}

const targets = {
    "linux-x64": {target: "bun-linux-x64", outfile: "./abapgen-linux-x64"},
    "linux-arm64": {target: "bun-linux-arm64", outfile: "./abapgen-linux-arm64"},
    "darwin-x64": {target: "bun-darwin-x64", outfile: "./abapgen-macos-x64"},
    "darwin-arm64": {target: "bun-darwin-arm64", outfile: "./abapgen-macos-arm64"},
    "win32-x64": {target: "bun-windows-x64", outfile: "./abapgen-win-x64"},
    "win32-arm64": {target: "bun-windows-arm64", outfile: "./abapgen-win-arm64"},
} as const

const host = targets[`${process.platform}-${process.arch}` as keyof typeof targets]
if (!host) {
    console.error(`Unsupported build platform: ${process.platform}-${process.arch}`)
    process.exit(1)
}
const {target, outfile} = host

console.log(`Building ${target}…`)

const result = await Bun.build({
    entrypoints: ["./src/parse-abap.ts"],
    compile: {target, outfile, aot: true, trim: true},
    // No identifier minification: the JSON `type` field is derived from
    // abaplint statement class names via `constructor.name`, and minifying
    // identifiers mangles them (keepNames does not cover bundled node_modules
    // classes). Do not enable `obfuscate` either, it empties those names.
    minify: {whitespace: true, syntax: true},
})
if (!result.success) {
    const logs = result.logs.map(l => l.message).join("\n")
    console.error(`${target}: build failed\n${logs}`)
    process.exit(1)
}
console.log(`  ✓ ${outfile}${target.startsWith("bun-windows") ? ".exe" : ""}`)
