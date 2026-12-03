import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import {spawnSync, type SpawnSyncReturns} from "node:child_process"
import {describe, expect, it} from "bun:test"

const parser = path.join(import.meta.dir, "..", "src", "parse-abap.ts")

// process.execPath is the bun binary running the tests, so the parser is
// exercised the same way it runs in production (bun executing TS directly).
function runParser(args: string[]): SpawnSyncReturns<string> {
    return spawnSync(process.execPath, [parser, ...args], {encoding: "utf8"})
}

interface Fixture {
    tmpDir: string
    srcDir: string
    outDir: string
    result: SpawnSyncReturns<string>
}

function runFixture(code: string, filename: string, assertFn: (fixture: Fixture) => void): void {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "abapgen-tests-"))
    const srcDir = path.join(tmpDir, "src")
    const outDir = path.join(tmpDir, "out")
    fs.mkdirSync(srcDir, {recursive: true})
    fs.writeFileSync(path.join(srcDir, filename), code)

    const result = runParser([srcDir, outDir])
    try {
        assertFn({tmpDir, srcDir, outDir, result})
    } finally {
        fs.rmSync(tmpDir, {recursive: true, force: true})
    }
}

interface StatementJson {
    type: string
    tokens: { str: string }[]
    start: { row: number; col: number }
    end: { row: number; col: number }
}

interface AstJson {
    file: string
    objectType: string
    statements: StatementJson[]
}

function readJsonOutput(outDir: string, abapFilename: string): AstJson {
    const jsonName = abapFilename.replace(/\.abap$/, ".json")
    return JSON.parse(fs.readFileSync(path.join(outDir, jsonName), "utf8"))
}

describe("abapgen basic functionality", () => {
    it("should emit JSON for a simple class definition", () => {
        const code = `CLASS zcl_simple DEFINITION PUBLIC.
  PUBLIC SECTION.
    METHODS greet
      IMPORTING iv_name TYPE string
      RETURNING VALUE(rv_result) TYPE string.
ENDCLASS.
CLASS zcl_simple IMPLEMENTATION.
  METHOD greet.
    rv_result = iv_name.
  ENDMETHOD.
ENDCLASS.
`
        runFixture(code, "zcl_simple.clas.abap", ({outDir, result}) => {
            expect(result.status).toBe(0)
            expect(result.stdout).toMatch(/^OK /m)

            const ast = readJsonOutput(outDir, "zcl_simple.clas.abap")
            expect(ast.file).toBe("zcl_simple.clas.abap")
            expect(ast.objectType).toBe("CLAS")
            expect(Array.isArray(ast.statements)).toBe(true)
            expect(ast.statements.length).toBeGreaterThan(0)
        })
    })

    it("should record statement types and tokens", () => {
        const code = `REPORT z_hello.
WRITE 'hello'.
`
        runFixture(code, "z_hello.prog.abap", ({outDir}) => {
            const ast = readJsonOutput(outDir, "z_hello.prog.abap")
            const types = ast.statements.map(s => s.type)
            expect(types).toContain("Report")
            expect(types).toContain("Write")

            const write = ast.statements.find(s => s.type === "Write")
            expect(write?.tokens.map(t => t.str)).toEqual(["WRITE", "'hello'", "."])
        })
    })

    it("should include row/col position info for each statement", () => {
        const code = `REPORT z_pos.
WRITE 'x'.
`
        runFixture(code, "z_pos.prog.abap", ({outDir}) => {
            const ast = readJsonOutput(outDir, "z_pos.prog.abap")
            for (const stmt of ast.statements) {
                expect(stmt.start).toEqual(expect.objectContaining({
                    row: expect.any(Number),
                    col: expect.any(Number)
                }))
                expect(stmt.end).toEqual(expect.objectContaining({
                    row: expect.any(Number),
                    col: expect.any(Number)
                }))
            }
            const write = ast.statements.find(s => s.type === "Write")
            expect(write?.start.row).toBe(2)
        })
    })

    it("should process every .abap file in the input directory", () => {
        const codeA = `REPORT z_a.\n`
        const codeB = `REPORT z_b.\n`
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "abapgen-tests-"))
        const srcDir = path.join(tmpDir, "src")
        const outDir = path.join(tmpDir, "out")
        fs.mkdirSync(srcDir, {recursive: true})
        fs.writeFileSync(path.join(srcDir, "z_a.prog.abap"), codeA)
        fs.writeFileSync(path.join(srcDir, "z_b.prog.abap"), codeB)

        try {
            const result = runParser([srcDir, outDir])
            expect(result.status).toBe(0)
            expect(fs.existsSync(path.join(outDir, "z_a.prog.json"))).toBe(true)
            expect(fs.existsSync(path.join(outDir, "z_b.prog.json"))).toBe(true)
        } finally {
            fs.rmSync(tmpDir, {recursive: true, force: true})
        }
    })

    it("should skip non-.abap files in the input directory", () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "abapgen-tests-"))
        const srcDir = path.join(tmpDir, "src")
        const outDir = path.join(tmpDir, "out")
        fs.mkdirSync(srcDir, {recursive: true})
        fs.writeFileSync(path.join(srcDir, "note.txt"), "not abap")
        fs.writeFileSync(path.join(srcDir, "z_valid.prog.abap"), "REPORT z_valid.\n")

        try {
            const result = runParser([srcDir, outDir])
            expect(result.status).toBe(0)
            expect(fs.existsSync(path.join(outDir, "note.json"))).toBe(false)
            expect(fs.existsSync(path.join(outDir, "z_valid.prog.json"))).toBe(true)
        } finally {
            fs.rmSync(tmpDir, {recursive: true, force: true})
        }
    })

    it("should never scan hidden folders, i.e. folders whose name starts with a dot", () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "abapgen-tests-"))
        const srcDir = path.join(tmpDir, "src")
        const outDir = path.join(tmpDir, "out")
        const files = [
            "z_main.prog.abap",
            "pkg/z_pkg.prog.abap",
            ".cache/z_cache.prog.abap",
            ".cache/deep/z_deep.prog.abap",
            "pkg/.venv/z_venv.prog.abap",
        ]
        for (const file of files) {
            fs.mkdirSync(path.dirname(path.join(srcDir, file)), {recursive: true})
            fs.writeFileSync(path.join(srcDir, file), "REPORT z.\n")
        }

        try {
            const result = runParser([srcDir, outDir])
            expect(result.status).toBe(0)
            const written = (fs.readdirSync(outDir, {recursive: true}) as string[])
                .filter(entry => entry.endsWith(".json"))
                .map(entry => entry.split(path.sep).join("/"))
                .sort()
            expect(written).toEqual(["pkg/z_pkg.prog.json", "z_main.prog.json"])
            expect(result.stdout).not.toContain(".cache")
            expect(result.stdout).not.toContain(".venv")
        } finally {
            fs.rmSync(tmpDir, {recursive: true, force: true})
        }
    })

    it("should scan the input directory itself even if it is hidden or below a hidden folder", () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "abapgen-tests-"))
        const srcDir = path.join(tmpDir, ".hidden", "src")
        const outDir = path.join(tmpDir, "out")
        fs.mkdirSync(path.join(srcDir, ".cache"), {recursive: true})
        fs.writeFileSync(path.join(srcDir, "z_main.prog.abap"), "REPORT z_main.\n")
        fs.writeFileSync(path.join(srcDir, ".cache", "z_cache.prog.abap"), "REPORT z_cache.\n")

        try {
            const result = runParser([srcDir, outDir])
            expect(result.status).toBe(0)
            expect(fs.existsSync(path.join(outDir, "z_main.prog.json"))).toBe(true)
            expect(fs.existsSync(path.join(outDir, ".cache"))).toBe(false)
        } finally {
            fs.rmSync(tmpDir, {recursive: true, force: true})
        }
    })

    describe("--exclude-regex", () => {
        const files = ["z_main.prog.abap", "pkg/z_pkg.prog.abap", "gen/z_gen.prog.abap", "gen/deep/z_deep.prog.abap"]

        function jsonOutputs(extraArgs: string[]): {status: number | null; stderr: string; written: string[]} {
            const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "abapgen-tests-"))
            const srcDir = path.join(tmpDir, "src")
            const outDir = path.join(tmpDir, "out")
            for (const file of files) {
                fs.mkdirSync(path.dirname(path.join(srcDir, file)), {recursive: true})
                fs.writeFileSync(path.join(srcDir, file), "REPORT z.\n")
            }
            try {
                const result = runParser([...extraArgs, srcDir, outDir])
                const written = fs.existsSync(outDir)
                    ? (fs.readdirSync(outDir, {recursive: true}) as string[])
                          .filter(entry => entry.endsWith(".json"))
                          .map(entry => entry.split(path.sep).join("/"))
                          .sort()
                    : []
                return {status: result.status, stderr: result.stderr, written}
            } finally {
                fs.rmSync(tmpDir, {recursive: true, force: true})
            }
        }

        const all = ["gen/deep/z_deep.prog.json", "gen/z_gen.prog.json", "pkg/z_pkg.prog.json", "z_main.prog.json"]

        it("should exclude a file whose relative path fully matches", () => {
            const {status, written} = jsonOutputs(["--exclude-regex", "z_main\\.prog\\.abap"])
            expect(status).toBe(0)
            expect(written).toEqual(all.filter(file => file !== "z_main.prog.json"))
        })

        it("should exclude everything below a directory whose relative path fully matches", () => {
            const {status, written} = jsonOutputs(["--exclude-regex", "gen"])
            expect(status).toBe(0)
            expect(written).toEqual(["pkg/z_pkg.prog.json", "z_main.prog.json"])
        })

        it("should accept the --exclude-regex=<regex> form", () => {
            const {written} = jsonOutputs(["--exclude-regex=gen"])
            expect(written).toEqual(["pkg/z_pkg.prog.json", "z_main.prog.json"])
        })

        it("should not exclude anything if the regex only matches a part of the path or is empty", () => {
            expect(jsonOutputs(["--exclude-regex", "ge"]).written).toEqual(all)
            expect(jsonOutputs(["--exclude-regex", "z_main"]).written).toEqual(all)
            expect(jsonOutputs(["--exclude-regex", ""]).written).toEqual(all)
        })

        it("should exit non-zero if the regex is invalid", () => {
            const {status, stderr, written} = jsonOutputs(["--exclude-regex", "(unclosed"])
            expect(status).not.toBe(0)
            expect(stderr).toContain("Invalid --exclude-regex")
            expect(written).toEqual([])
        })

        it("should exit non-zero if the regex is missing", () => {
            const result = runParser(["--exclude-regex"])
            expect(result.status).not.toBe(0)
        })
    })

    it("should accept a single .abap file as input (not just a directory)", () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "abapgen-tests-"))
        const outDir = path.join(tmpDir, "out")
        const inputFile = path.join(tmpDir, "z_single.prog.abap")
        fs.writeFileSync(inputFile, "REPORT z_single.\n")

        try {
            const result = runParser([inputFile, outDir])
            expect(result.status).toBe(0)
            expect(fs.existsSync(path.join(outDir, "z_single.prog.json"))).toBe(true)
        } finally {
            fs.rmSync(tmpDir, {recursive: true, force: true})
        }
    })

    it("should exit non-zero when called without arguments", () => {
        const result = runParser([])
        expect(result.status).not.toBe(0)
        expect(result.stderr).toMatch(/Usage/)
    })

    it("should exit non-zero when called with input but no output dir", () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "abapgen-tests-"))
        try {
            const result = runParser([tmpDir])
            expect(result.status).not.toBe(0)
            expect(result.stderr).toMatch(/Usage/)
        } finally {
            fs.rmSync(tmpDir, {recursive: true, force: true})
        }
    })

    it("should fail (non-zero exit) when the input path does not exist", () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "abapgen-tests-"))
        const missing = path.join(tmpDir, "does-not-exist")
        const outDir = path.join(tmpDir, "out")
        try {
            const result = runParser([missing, outDir])
            expect(result.status).not.toBe(0)
            expect(result.stderr).toMatch(/ENOENT/)
        } finally {
            fs.rmSync(tmpDir, {recursive: true, force: true})
        }
    })

    it("should not crash on an empty .abap file", () => {
        runFixture("", "z_empty.prog.abap", ({result}) => {
            expect(result.status).toBe(0)
            expect(result.stderr).not.toMatch(/TypeError|SyntaxError|ReferenceError/)
            // Either OK (empty statements array) or ERR (no object) — both fine.
            expect(result.stdout).toMatch(/^(OK|ERR) /m)
        })
    })

    it("should exit cleanly when the input dir only contains non-.abap files", () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "abapgen-tests-"))
        const srcDir = path.join(tmpDir, "src")
        const outDir = path.join(tmpDir, "out")
        fs.mkdirSync(srcDir, {recursive: true})
        fs.writeFileSync(path.join(srcDir, "readme.md"), "# not abap")
        fs.writeFileSync(path.join(srcDir, "config.yaml"), "key: value")

        try {
            const result = runParser([srcDir, outDir])
            expect(result.status).toBe(0)
            expect(fs.readdirSync(outDir)).toEqual([])
        } finally {
            fs.rmSync(tmpDir, {recursive: true, force: true})
        }
    })

    it("should parse FORM routines", () => {
        const code = `REPORT z_form.
FORM greet USING iv_name TYPE string.
  WRITE iv_name.
ENDFORM.
`
        runFixture(code, "z_form.prog.abap", ({outDir}) => {
            const ast = readJsonOutput(outDir, "z_form.prog.abap")
            const types = ast.statements.map(s => s.type)
            expect(types).toContain("Form")
            expect(types).toContain("EndForm")
        })
    })

    it("should exit cleanly and emit no JSON when the input directory has no .abap files", () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "abapgen-tests-"))
        const srcDir = path.join(tmpDir, "src")
        const outDir = path.join(tmpDir, "out")
        fs.mkdirSync(srcDir, {recursive: true})

        try {
            const result = runParser([srcDir, outDir])
            expect(result.status).toBe(0)
            expect(fs.existsSync(outDir)).toBe(true)
            expect(fs.readdirSync(outDir)).toEqual([])
        } finally {
            fs.rmSync(tmpDir, {recursive: true, force: true})
        }
    })

    it("should not crash when given a filename that does not map to an ABAP object", () => {
        // @abaplint identifies object types from the filename suffix (.prog.abap,
        // .clas.abap, .intf.abap, etc). A bare `.abap` without a recognized
        // suffix exercises the !obj/!file branch in the parser, which should
        // print ERR and keep going rather than crash.
        const code = `REPORT z_x.\n`
        runFixture(code, "random_name.abap", ({result}) => {
            expect(result.status).toBe(0)
            // Either ERR (fell through no-object branch) or OK (abaplint inferred
            // it as a program) — both are acceptable, what matters is: no crash,
            // no output in the broken-object case.
            expect(result.stdout).toMatch(/^(OK|ERR) /m)
            expect(result.stderr).not.toMatch(/TypeError|SyntaxError|ReferenceError/)
        })
    })

    it("should preserve UTF-8 characters in token strings", () => {
        const code = `REPORT z_utf8.
WRITE 'héllo wörld — €'.
`
        runFixture(code, "z_utf8.prog.abap", ({outDir}) => {
            const ast = readJsonOutput(outDir, "z_utf8.prog.abap")
            const write = ast.statements.find(s => s.type === "Write")
            expect(write).toBeDefined()
            const literal = write?.tokens.map(t => t.str).find(s => s.startsWith("'"))
            expect(literal).toBe("'héllo wörld — €'")
        })
    })

    it("should set objectType to INTF for interface definitions", () => {
        const code = `INTERFACE zif_thing PUBLIC.
  METHODS do_it.
ENDINTERFACE.
`
        runFixture(code, "zif_thing.intf.abap", ({outDir}) => {
            const ast = readJsonOutput(outDir, "zif_thing.intf.abap")
            expect(ast.objectType).toBe("INTF")
            const types = ast.statements.map(s => s.type)
            expect(types).toContain("Interface")
            expect(types).toContain("EndInterface")
        })
    })

    it("should emit Method statements for class method implementations", () => {
        const code = `CLASS zcl_m DEFINITION PUBLIC.
  PUBLIC SECTION.
    METHODS do_it.
ENDCLASS.
CLASS zcl_m IMPLEMENTATION.
  METHOD do_it.
    DATA lv_x TYPE i.
    lv_x = 1.
  ENDMETHOD.
ENDCLASS.
`
        runFixture(code, "zcl_m.clas.abap", ({outDir}) => {
            const ast = readJsonOutput(outDir, "zcl_m.clas.abap")
            const types = ast.statements.map(s => s.type)
            expect(types).toContain("ClassDefinition")
            expect(types).toContain("MethodDef")
            expect(types).toContain("ClassImplementation")
            expect(types).toContain("MethodImplementation")
            expect(types).toContain("EndMethod")
            expect(types).toContain("Data")
        })
    })
})
