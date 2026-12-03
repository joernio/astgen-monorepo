#!/usr/bin/env bun
// Usage: parse-abap.ts [--exclude-regex <regex>] <input-dir> <output-dir>
// Dumps raw @abaplint/core statements as JSON. All interpretation happens
// downstream (e.g. in AbapJsonParser.scala in the joern abap2cpg frontend).

import * as fs from "node:fs"
import * as path from "node:path"
import {ABAPFile, ABAPObject, MemoryFile, Registry} from "@abaplint/core"

const USAGE = "Usage: parse-abap.ts [--exclude-regex <regex>] <input-dir> <output-dir>\n"

// Command line: `--exclude-regex <regex>` (or `--exclude-regex=<regex>`) and the two positional arguments.
function parseArgs(args: string[]): {positional: string[]; excludeRegex?: string} {
    const positional: string[] = []
    let excludeRegex: string | undefined
    for (let i = 0; i < args.length; i++) {
        const arg = args[i]
        if (arg === "--exclude-regex") {
            excludeRegex = args[++i]
            if (excludeRegex === undefined) {
                process.stderr.write(`--exclude-regex needs a value\n${USAGE}`)
                process.exit(1)
            }
        } else if (arg.startsWith("--exclude-regex=")) {
            excludeRegex = arg.slice("--exclude-regex=".length)
        } else {
            positional.push(arg)
        }
    }
    return {positional, excludeRegex}
}

const {positional, excludeRegex} = parseArgs(process.argv.slice(2))
const [inputArg, outputDir] = positional
if (!inputArg || !outputDir || positional.length !== 2) {
    process.stderr.write(USAGE)
    process.exit(1)
}

// A path is excluded if the regex matches the whole path relative to the input directory, with the separator of the
// operating system (so write `[/\\]` to be portable). A directory that matches is not entered. An empty regex excludes
// nothing.
function compileExclude(regex: string | undefined): (relPath: string) => boolean {
    if (!regex) return () => false
    try {
        const whole = new RegExp(`^(?:${regex})$`)
        return relPath => whole.test(relPath)
    } catch (e) {
        process.stderr.write(`Invalid --exclude-regex '${regex}': ${(e as Error).message}\n`)
        process.exit(1)
    }
}

const isExcluded = compileExclude(excludeRegex)

fs.mkdirSync(outputDir, {recursive: true})

// Hidden folders (".cache", ".git", ".venv", ...) hold caches and tool state, never the sources of the project, and
// can be huge. They are never entered, wherever they are below the input directory. The input directory itself is
// scanned even if it is hidden.
function isHiddenDirectory(name: string): boolean {
    return name.startsWith(".")
}

function* walkAbap(dir: string, relPrefix = ""): Generator<[string, string]> {
    for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
        const abs = path.join(dir, entry.name)
        const rel = relPrefix ? path.join(relPrefix, entry.name) : entry.name
        if (isExcluded(rel)) {
            continue
        }
        if (entry.isDirectory()) {
            if (!isHiddenDirectory(entry.name)) yield* walkAbap(abs, rel)
        } else if (entry.isFile() && entry.name.endsWith(".abap")) {
            yield [abs, rel]
        }
    }
}

const pairs: [string, string][] = fs.statSync(inputArg).isDirectory()
    ? [...walkAbap(inputArg)]
    : [[inputArg, path.basename(inputArg)]]

for (const [absPath, relPath] of pairs) {
    const relName = path.basename(relPath)
    try {
        const reg = new Registry()
        reg.addFile(new MemoryFile(relName, fs.readFileSync(absPath, "utf8")))
        reg.parse()

        const obj = reg.getFirstObject()
        // ABAPObjects sequence their files (includes etc.); other object types
        // only expose unordered getFiles(). Either way we need an ABAPFile to
        // read statements from.
        const candidate = obj instanceof ABAPObject ? obj.getSequencedFiles()[0] : obj?.getFiles()[0]
        const file = candidate instanceof ABAPFile ? candidate : undefined
        if (!obj || !file) {
            process.stdout.write(`ERR ${absPath}\n`)
            continue
        }

        const statements = file.getStatements().map(s => ({
            type: s.get().constructor.name,
            tokens: s.getTokens().map(t => ({str: t.getStr()})),
            start: {row: s.getStart().getRow(), col: s.getStart().getCol()},
            end: {row: s.getEnd().getRow(), col: s.getEnd().getCol()},
        }))

        const outPath = path.join(outputDir, relPath.replace(/\.abap$/, ".json"))
        fs.mkdirSync(path.dirname(outPath), {recursive: true})
        fs.writeFileSync(outPath, JSON.stringify({file: relName, objectType: obj.getType(), statements}))
        process.stdout.write(`OK ${outPath}\n`)
    } catch (e) {
        process.stderr.write(`Error: ${absPath}: ${(e as Error).message}\n`)
        process.stdout.write(`ERR ${absPath}\n`)
    }
}
