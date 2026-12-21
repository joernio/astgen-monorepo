import * as path from "node:path"
import * as fs from "node:fs"

import start from "../src/Pipeline"
import {compileExcludeRegex} from "../src/FileUtils"
import {findOffsets, setupProject, setupTestFixture, withTmpDir, writeFiles} from "./helpers"

describe("astgen basic functionality", () => {
    it("emits ast and typemap matching variable types for a CommonJS module", async () => {
        const code = `const somedata = require('../../package.json');
          const foo = "Something";
          const bar = {
            foo
          };
          exports.foo = bar.foo;
          module.exports = bar;`

        await setupTestFixture(code, "main.js", {}, (tmpDir, testFile) => {
            const resultAst = fs.readFileSync(path.join(tmpDir, "ast_out", "main.js.json")).toString()
            expect(resultAst).toContain("\"fullName\":\"" + testFile.replaceAll("\\", "\\\\") + "\"")
            expect(resultAst).toContain("\"relativeName\":\"main.js\"")

            const parsed = JSON.parse(fs.readFileSync(path.join(tmpDir, "ast_out", "main.js.typemap")).toString())
            expect(parsed[findOffsets(code, "'../../package.json'")]).toEqual("string")
            expect(parsed[findOffsets(code, "foo", 0)]).toEqual("string")
            expect(parsed[findOffsets(code, "bar", 0)]).toEqual("{ foo: string; }")
            expect(parsed[findOffsets(code, "foo", 1)]).toEqual("string")
            // TypeScript 7 infers the CommonJS `exports.foo = ...` assignment; 6.x reported `{ foo: any; }`.
            expect(parsed[findOffsets(code, "exports", 0)]).toEqual("{ foo: string; }")
            expect(parsed[findOffsets(code, "bar", 2)]).toEqual("{ foo: string; }")
            expect(parsed[findOffsets(code, "module.exports = bar")]).toEqual("{ foo: string; }")
        })
    })

    it("should parse a simple js file correctly", async () => {
        const code = "console.log(\"Hello, world!\");"

        await setupTestFixture(code, "main.js", {}, (tmpDir, testFile) => {
            const resultAst = fs.readFileSync(path.join(tmpDir, "ast_out", "main.js.json")).toString()
            expect(resultAst).toContain("\"fullName\":\"" + testFile.replaceAll("\\", "\\\\") + "\"")
            expect(resultAst).toContain("\"relativeName\":\"main.js\"")

            const parsed = JSON.parse(fs.readFileSync(path.join(tmpDir, "ast_out", "main.js.typemap")).toString())
            expect(parsed[findOffsets(code, "console")]).toEqual("Console")
            expect(parsed[findOffsets(code, "log")]).toEqual("(...data: any[]) => void")
            expect(parsed[findOffsets(code, "console.log")]).toEqual("(...data: any[]) => void")
            expect(parsed[findOffsets(code, "\"Hello, world!\"")]).toEqual("string")
            expect(parsed[findOffsets(code, "console.log(\"Hello, world!\")")]).toEqual("void")
        })
    })

    it("keeps loc.start and loc.end on every node (Babel shares Position objects)", async () => {
        const code = [
            "import {x} from \"y\"",
            "class A<T> { m(a?: T): void {} }",
            "const f = (a: string) => a + x",
            "",
        ].join("\n")

        await setupTestFixture(code, "main.ts", {tsTypes: false}, (tmpDir) => {
            const parsed = JSON.parse(fs.readFileSync(path.join(tmpDir, "ast_out", "main.ts.json")).toString())
            const offenders: string[] = []
            let nodes = 0
            const visit = (n: any): void => {
                if (Array.isArray(n)) return n.forEach(visit)
                if (n === null || typeof n !== "object") return
                if (typeof n.type === "string" && typeof n.start === "number") {
                    nodes++
                    if (!n.loc?.start || !n.loc?.end) offenders.push(`${n.type}@${n.start}`)
                }
                for (const k of Object.keys(n)) if (k !== "loc") visit(n[k])
            }
            visit(parsed.ast)
            expect(nodes).toBeGreaterThan(20)
            expect(offenders).toEqual([])
        })
    })

    it("should exclude files by relative file path correctly", async () => {
        const code = "console.log(\"Hello, world!\");"
        const config = {tsTypes: false, "exclude-file": ["main.js"]}

        await setupTestFixture(code, "main.js", config, (tmpDir) => {
            expect(fs.existsSync(path.join(tmpDir, "ast_out", "main.js.json"))).toBe(false)
        })
    })

    it("should exclude files by absolute file path correctly", async () => {
        const code = "console.log(\"Hello, world!\");"

        await setupTestFixture(code, "main.js", {tsTypes: false}, (tmpDir) => {
            expect(fs.existsSync(path.join(tmpDir, "ast_out", "main.js.json"))).toBe(false)
        }, (_, testFile) => [testFile])
    })

    it("should exclude files by relative file path with dir correctly", async () => {
        const code = "console.log(\"Hello, world!\");"
        const config = {tsTypes: false, "exclude-file": [path.join("src", "main.js")]}

        await setupTestFixture(code, "src/main.js", config, (tmpDir) => {
            expect(fs.existsSync(path.join(tmpDir, "ast_out", "src", "main.js.json"))).toBe(false)
        })
    })

    it("should exclude files by relative dir path correctly", async () => {
        const code = "console.log(\"Hello, world!\");"
        const config = {tsTypes: false, "exclude-file": ["src"]}

        await setupTestFixture(code, "src/main.js", config, (tmpDir) => {
            expect(fs.existsSync(path.join(tmpDir, "ast_out", "src", "main.js.json"))).toBe(false)
        })
    })

    it("should exclude files by absolute dir path correctly", async () => {
        const code = "console.log(\"Hello, world!\");"

        await setupTestFixture(code, "src/main.js", {tsTypes: false}, (tmpDir) => {
            expect(fs.existsSync(path.join(tmpDir, "ast_out", "src", "main.js.json"))).toBe(false)
        }, (tmpDir) => [path.join(tmpDir, "src")])
    })

    it("should not exclude sibling paths when excluding a directory prefix", async () => {
        await setupProject(
            [
                {name: path.join("src", "app", "main.js"), code: "const x = 1;"},
                {name: path.join("src", "application", "main.js"), code: "const y = 2;"},
            ],
            {tsTypes: false, "exclude-file": [path.join("src", "app")]},
            (tmpDir) => {
                expect(fs.existsSync(path.join(tmpDir, "ast_out", "src", "app", "main.js.json"))).toBe(false)
                expect(fs.existsSync(path.join(tmpDir, "ast_out", "src", "application", "main.js.json"))).toBe(true)
            },
        )
    })

    it("should treat a trailing-separator exclude path the same as a bare path", async () => {
        await setupProject(
            [{name: path.join("src", "app", "main.js"), code: "const x = 1;"}],
            {tsTypes: false, "exclude-file": [path.join("src", "app") + path.sep]},
            (tmpDir) => {
                expect(fs.existsSync(path.join(tmpDir, "ast_out", "src", "app", "main.js.json"))).toBe(false)
            },
        )
    })

    it("should not match anything when an exclude path resolves outside the source root", async () => {
        await setupProject(
            [{name: path.join("src", "main.js"), code: "const x = 1;"}],
            {tsTypes: false, "exclude-file": [path.join("..", "elsewhere")]},
            (tmpDir) => {
                expect(fs.existsSync(path.join(tmpDir, "ast_out", "src", "main.js.json"))).toBe(true)
            },
        )
    })

    it("should exclude files by regex correctly", async () => {
        const code = "console.log(\"Hello, world!\");"
        const config = {tsTypes: false, "exclude-file": [], "exclude-regex": /.*main.*/i}

        await setupTestFixture(code, "main.js", config, (tmpDir) => {
            expect(fs.existsSync(path.join(tmpDir, "ast_out", "main.js.json"))).toBe(false)
        })
    })

    describe("--exclude-regex", () => {
        const sep = path.sep === "\\" ? "[/\\\\]" : "/"
        const files = [
            {name: "main.js", code: "const a = 1;"},
            {name: path.join("pkg", "lib.js"), code: "const b = 2;"},
            {name: path.join("pkg", "Util.js"), code: "const c = 3;"},
        ]
        const emitted = (tmpDir: string, name: string) => fs.existsSync(path.join(tmpDir, "ast_out", `${name}.json`))

        const run = async (pattern: string, check: (tmpDir: string) => void) =>
            setupProject(
                files,
                {tsTypes: false, "exclude-file": [], "exclude-regex": compileExcludeRegex(pattern)},
                check,
            )

        it("excludes a file whose relative path fully matches", async () => {
            await run("main\\.js", (tmpDir) => {
                expect(emitted(tmpDir, "main.js")).toBe(false)
                expect(emitted(tmpDir, path.join("pkg", "lib.js"))).toBe(true)
            })
        })

        it("excludes everything below a directory whose relative path matches", async () => {
            await run(`pkg${sep}.*`, (tmpDir) => {
                expect(emitted(tmpDir, "main.js")).toBe(true)
                expect(emitted(tmpDir, path.join("pkg", "lib.js"))).toBe(false)
            })
        })

        it("supports lookaheads on the relative path", async () => {
            await run(`(?!pkg${sep}.*$).*\\.js`, (tmpDir) => {
                expect(emitted(tmpDir, "main.js")).toBe(false)
                expect(emitted(tmpDir, path.join("pkg", "lib.js"))).toBe(true)
            })
        })

        it("does not exclude on a partial match", async () => {
            await run("ain", (tmpDir) => {
                expect(emitted(tmpDir, "main.js")).toBe(true)
            })
        })

        it("does not match the absolute path", async () => {
            await run(`${sep}.*main\\.js`, (tmpDir) => {
                expect(emitted(tmpDir, "main.js")).toBe(true)
            })
        })

        it("is case-sensitive", async () => {
            await run(`pkg${sep}util\\.js`, (tmpDir) => {
                expect(emitted(tmpDir, path.join("pkg", "Util.js"))).toBe(true)
            })
            await run(`pkg${sep}Util\\.js`, (tmpDir) => {
                expect(emitted(tmpDir, path.join("pkg", "Util.js"))).toBe(false)
            })
        })

        it("ignores an invalid regex", () => {
            expect(compileExcludeRegex("(")).toBeUndefined()
        })
    })

    it("should skip files with more than 50000 lines", async () => {
        const code = Array(50001).fill("const x = 1;").join("\n")

        await setupTestFixture(code, "huge.ts", {}, (tmpDir) => {
            expect(fs.existsSync(path.join(tmpDir, "ast_out", "huge.ts.json"))).toBe(false)
        })
    })

    it("should process files with exactly 50000 lines", async () => {
        const code = Array(50000).fill("const x = 1;").join("\n")

        await setupTestFixture(code, "exact-limit.ts", {tsTypes: false}, (tmpDir) => {
            expect(fs.existsSync(path.join(tmpDir, "ast_out", "exact-limit.ts.json"))).toBe(true)
        })
    }, 20000)

    it("should skip files with a line longer than 10000 bytes", async () => {
        const longLine = "const x = \"" + "a".repeat(10001) + "\";"
        const code = `const y = 1;\n${longLine}\nconst z = 2;`

        await setupTestFixture(code, "longline.ts", {}, (tmpDir) => {
            expect(fs.existsSync(path.join(tmpDir, "ast_out", "longline.ts.json"))).toBe(false)
        })
    })

    it("should skip files larger than 5MB", async () => {
        const code = "x".repeat(5 * 1024 * 1024 + 1)

        await setupTestFixture(code, "huge.ts", {}, (tmpDir) => {
            expect(fs.existsSync(path.join(tmpDir, "ast_out", "huge.ts.json"))).toBe(false)
        })
    })

    it("should process files just under all size thresholds", async () => {
        const normalLine = "const x = \"" + "a".repeat(9980) + "\";"
        const code = `${normalLine}\nconst y = 1;`

        await setupTestFixture(code, "borderline.ts", {}, (tmpDir) => {
            expect(fs.existsSync(path.join(tmpDir, "ast_out", "borderline.ts.json"))).toBe(true)
        })
    })

    it("should produce bounded-length type strings for complex union types", async () => {
        // Validates that the pipeline produces short type strings for complex types.
        // TypeScript's own truncation (~160 chars) handles this; the 500-char guard in
        // safeTypeToString is a defense-in-depth layer for future TS version changes.
        const code = `
            type Long = "a1"|"a2"|"a3"|"a4"|"a5"|"a6"|"a7"|"a8"|"a9"|"a10"|
                        "b1"|"b2"|"b3"|"b4"|"b5"|"b6"|"b7"|"b8"|"b9"|"b10"|
                        "c1"|"c2"|"c3"|"c4"|"c5"|"c6"|"c7"|"c8"|"c9"|"c10"|
                        "d1"|"d2"|"d3"|"d4"|"d5"|"d6"|"d7"|"d8"|"d9"|"d10"|
                        "e1"|"e2"|"e3"|"e4"|"e5"|"e6"|"e7"|"e8"|"e9"|"e10"|
                        "f1"|"f2"|"f3"|"f4"|"f5"|"f6"|"f7"|"f8"|"f9"|"f10";
            const x: Long = "a1";
`
        await setupTestFixture(code, "main.ts", {tsTypes: true}, (tmpDir) => {
            const resultTypes = fs.readFileSync(path.join(tmpDir, "ast_out", "main.ts.typemap")).toString()
            const parsed = JSON.parse(resultTypes)
            const values = Object.values(parsed) as string[]
            expect(values.every((v) => v.length <= 500)).toBe(true)
        })
    })

    it("should generate AST and typemap outputs for multiple files with tsTypes enabled", async () => {
        const files = [
            {name: "src/a.ts", code: "const a: string = 'x';"},
            {name: "src/b.ts", code: "const b: number = 42;"},
            {name: "src/c.ts", code: "const c: boolean = true;"},
            {name: "src/d.ts", code: "const d: string = 'y';"},
            {name: "src/e.ts", code: "const e: number = 7;"},
        ]

        await setupProject(files, {type: "ts", tsTypes: true}, (tmpDir) => {
            for (const file of files) {
                const baseName = path.basename(file.name)
                const jsonPath = path.join(tmpDir, "ast_out", "src", `${baseName}.json`)
                const typemapPath = path.join(tmpDir, "ast_out", "src", `${baseName}.typemap`)
                expect(fs.existsSync(jsonPath)).toBe(true)
                expect(fs.existsSync(typemapPath)).toBe(true)

                const ast = JSON.parse(fs.readFileSync(jsonPath, "utf-8"))
                expect(ast.relativeName).toBe(path.join("src", baseName))
                expect(ast.ast?.program?.body?.length).toBeGreaterThan(0)

                const typemap = JSON.parse(fs.readFileSync(typemapPath, "utf-8"))
                expect(Object.keys(typemap).length).toBeGreaterThan(0)
            }
        })
    })

    it("should emit byte-identical outputs across repeated runs", async () => {
        // Cross-file union fixture: without deterministic file ordering
        // (Pipeline sorts filePaths) and stableTypeOrdering (Defaults), the
        // union member order in u.ts.typemap depends on worker completion
        // order and can flip between runs.
        const files = [
            {name: "src/g1.ts", code: `class C1 { a: string }\n`},
            {name: "src/g2.ts", code: `class C2 { b: number }\nconst z = new C2()\n`},
            {name: "src/u.ts", code: `type T = "x" | C1 | "y" | C2\nconst t: T = "x"\n`},
        ]

        const snapshot = (dir: string): Record<string, string> => {
            const entries: Record<string, string> = {}
            const walk = (d: string): void => {
                for (const e of fs.readdirSync(d, {withFileTypes: true})) {
                    const p = path.join(d, e.name)
                    if (e.isDirectory()) walk(p)
                    else entries[path.relative(dir, p)] = fs.readFileSync(p, "utf-8")
                }
            }
            walk(dir)
            return entries
        }

        await withTmpDir(async (tmpDir) => {
            writeFiles(tmpDir, files)
            const base = {
                type: "ts",
                recurse: true,
                tsTypes: true,
                "exclude-file": [] as string[],
                src: path.join(tmpDir, "src"),
            }
            await start({...base, output: path.join(tmpDir, "out1")})
            await start({...base, output: path.join(tmpDir, "out2")})

            const run1 = snapshot(path.join(tmpDir, "out1"))
            const run2 = snapshot(path.join(tmpDir, "out2"))
            expect(run2).toEqual(run1)
            expect(Object.keys(run1).length).toBe(6)

            const uTypemap = JSON.parse(run1["u.ts.typemap"])
            expect(Object.values(uTypemap)).toContain(`"x" | "y" | C1 | C2`)
        })
    })

    it("should not run type extraction on files skipped during AST parsing", async () => {
        // A file rejected by validateBuffer (e.g. a minified single-line bundle
        // with a line over 10000 bytes) produces no AST. It must therefore also
        // be excluded from the TypeScript type-extraction phase: feeding such a
        // file to tsc is both pointless (the typemap is keyed by AST node
        // positions that were never emitted) and a hang risk (tsc's type
        // traversal blows up superlinearly on huge single-line minified input).
        const longLine = "const x = \"" + "a".repeat(10001) + "\";"
        const files = [
            {name: "src/normal.ts", code: "const a: number = 1;"},
            {name: "src/skipme.ts", code: `const y = 1;\n${longLine}\nconst z = 2;`},
        ]

        await setupProject(files, {type: "ts", tsTypes: true}, (tmpDir) => {
            // The valid file is fully processed.
            expect(fs.existsSync(path.join(tmpDir, "ast_out", "src", "normal.ts.json"))).toBe(true)
            expect(fs.existsSync(path.join(tmpDir, "ast_out", "src", "normal.ts.typemap"))).toBe(true)
            // The skipped file gets neither an AST nor a (orphaned) typemap.
            expect(fs.existsSync(path.join(tmpDir, "ast_out", "src", "skipme.ts.json"))).toBe(false)
            expect(fs.existsSync(path.join(tmpDir, "ast_out", "src", "skipme.ts.typemap"))).toBe(false)
        })
    })

    it("should emit outputs for many files in a single run", async () => {
        await withTmpDir(async (tmpDir) => {
            const files = Array.from({length: 150}, (_, i) => ({
                name: path.join("src", `file-${i}.js`),
                code: `const value${i} = ${i};`,
            }))
            writeFiles(tmpDir, files)

            await start({
                src: tmpDir,
                type: "js",
                output: path.join(tmpDir, "ast_out"),
                recurse: true,
                tsTypes: false,
                "exclude-file": [],
            })

            let outputCount = 0
            for (let i = 0; i < 150; i++) {
                if (fs.existsSync(path.join(tmpDir, "ast_out", "src", `file-${i}.js.json`))) {
                    outputCount++
                }
            }
            expect(outputCount).toBe(150)
        })
    })
})
