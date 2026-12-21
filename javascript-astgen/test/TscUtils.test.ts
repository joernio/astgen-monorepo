import * as path from "node:path"

import TscUtils, {decodePos, encodePos, type TypeMap} from "../src/TscUtils"
import * as Defaults from "../src/Defaults"
import {FileFixture, withTmpDir, writeFiles} from "./helpers"

describe("encodePos / decodePos", () => {
    it("round-trips representative positions", () => {
        const cases: [number, number][] = [
            [0, 0],
            [0, 1],
            [1, 0],
            [12, 27],
            [1234, 5678],
            [Defaults.MAX_FILE_SIZE_BYTES - 1, Defaults.MAX_FILE_SIZE_BYTES - 1],
        ]
        for (const [s, e] of cases) {
            const key = encodePos(s, e)
            expect(decodePos(key)).toEqual([s, e])
        }
    })

    it("round-trips a randomized sample within the supported range", () => {
        // POS_SHIFT (2^26) is more than 12x MAX_FILE_SIZE_BYTES (5MB), so any
        // position within a permitted file fits comfortably below the shift.
        const max = Defaults.MAX_FILE_SIZE_BYTES
        for (let i = 0; i < 200; i++) {
            const s = Math.floor(Math.random() * max)
            const e = Math.floor(Math.random() * max)
            const key = encodePos(s, e)
            expect(decodePos(key)).toEqual([s, e])
        }
    })

    it("produces distinct keys for distinct (start, end) pairs near the boundary", () => {
        const max = Defaults.MAX_FILE_SIZE_BYTES - 1
        expect(encodePos(max, 0)).not.toEqual(encodePos(0, max))
        expect(encodePos(max, max)).not.toEqual(encodePos(max - 1, max))
    })
})

describe("typeMapForFile determinism", () => {
    // Cross-file union mixing literal members with class types declared in
    // other (global-scope) files. Without stableTypeOrdering in
    // Defaults.DEFAULT_TSC_OPTIONS, tsc orders union members by
    // encounter-order type IDs, so the rendered string flips depending on the
    // program's root file order and on which file the checker is queried for
    // first. The Pipeline feeds files to TscUtils in sorted order, but these
    // tests deliberately shuffle both orders to prove the output is immune.
    const files: FileFixture[] = [
        {name: "g1.ts", code: `class C1 { a: string }\n`},
        {name: "g2.ts", code: `class C2 { b: number }\nconst z = new C2()\n`},
        {name: "u.ts", code: `type T = "x" | C1 | "y" | C2\nconst t: T = "x"\n`},
    ]

    it("renders identical type strings for any program and query order", async () => {
        await withTmpDir(async (tmpDir) => {
            writeFiles(tmpDir, files)
            const abs = (name: string): string => path.join(tmpDir, name)
            const rootOrders: string[][] = [
                ["g1.ts", "g2.ts", "u.ts"],
                ["u.ts", "g2.ts", "g1.ts"],
                ["g2.ts", "u.ts", "g1.ts"],
            ]
            const queryOrders: string[][] = [
                ["g2.ts", "u.ts"],
                ["u.ts", "g2.ts"],
            ]

            const rendered: string[] = []
            for (const roots of rootOrders) {
                for (const query of queryOrders) {
                    const utils = await TscUtils.create(roots.map(abs))
                    let uMap: Map<number, string> = new Map()
                    for (const f of query) {
                        const m = await utils.typeMapForFile(abs(f))
                        if (f === "u.ts") uMap = m
                    }
                    // Sort entries so the comparison does not rely on
                    // traversal/insertion order.
                    rendered.push(JSON.stringify([...uMap].sort((a, b) => a[0] - b[0])))
                    await utils.close()
                }
            }
            for (const r of rendered) {
                expect(r).toBe(rendered[0])
            }
        })
    }, 30000)

    it("renders union members in canonical content order", async () => {
        await withTmpDir(async (tmpDir) => {
            writeFiles(tmpDir, files)
            const utils = await TscUtils.create(files.map((f) => path.join(tmpDir, f.name)))
            const map = await utils.typeMapForFile(path.join(tmpDir, "u.ts"))
            await utils.close()
            const code = files[2].code
            const start = code.indexOf("t: T")
            expect(map.get(encodePos(start, start + 1))).toBe(`"x" | "y" | C1 | C2`)
        })
    })

    it("resolves return types of functions, methods and arrow functions", async () => {
        await withTmpDir(async (tmpDir) => {
            const code = [
                "export function f(a: number) { return [a] }",
                "export class K { m(): string { return 's' } get g() { return 1 } }",
                "export const arrow = (b: boolean) => b ? 'y' : 'n'",
                "",
            ].join("\n")
            writeFiles(tmpDir, [{name: "sig.ts", code}])
            const file = path.join(tmpDir, "sig.ts")
            const utils = await TscUtils.create([file])
            try {
                const map = await utils.typeMapForFile(file)
                const typeOf = (needle: string, from = 0): string | undefined => {
                    const start = code.indexOf(needle, from)
                    return map.get(encodePos(start, start + needle.length))
                }
                expect(typeOf("export function f(a: number) { return [a] }")).toBe("__ecma.Array")
                expect(typeOf("m(): string { return 's' }")).toBe("string")
                expect(typeOf("get g() { return 1 }")).toBe("number")
                expect(typeOf("(b: boolean) => b ? 'y' : 'n'")).toBe("string")
            } finally {
                await utils.close()
            }
        })
    })

    it("can be closed more than once", async () => {
        await withTmpDir(async (tmpDir) => {
            writeFiles(tmpDir, [{name: "a.ts", code: "export const a = 1\n"}])
            const utils = await TscUtils.create([path.join(tmpDir, "a.ts")])
            await utils.close()
            await utils.close()
        })
    })

    describe("failure handling", () => {
        const code = "export const a = 1\nexport const b = 'x'\nexport function f() { return [a] }\n"

        async function withUtils(run: (utils: TscUtils, file: string) => Promise<void>): Promise<void> {
            await withTmpDir(async (tmpDir) => {
                writeFiles(tmpDir, [{name: "m.ts", code}])
                const file = path.join(tmpDir, "m.ts")
                const utils = await TscUtils.create([file])
                try {
                    await run(utils, file)
                } finally {
                    await utils.close()
                }
            })
        }
        const checkerOf = (utils: TscUtils): any => (utils as any).checker

        it("falls back to node-by-node lookups when the batched lookup throws", async () => {
            await withUtils(async (utils, file) => {
                const expected = await utils.typeMapForFile(file)
                const checker = checkerOf(utils)
                const original = checker.getTypeAtLocation.bind(checker)
                checker.getTypeAtLocation = (arg: unknown) =>
                    Array.isArray(arg) ? Promise.reject(new Error("batch failed")) : original(arg)

                const actual = await utils.typeMapForFile(file)
                expect(actual.size).toBeGreaterThan(0)
                expect([...actual]).toEqual([...expected])
            })
        })

        it("renders each distinct type only once across files", async () => {
            await withUtils(async (utils, file) => {
                const checker = checkerOf(utils)
                const original = checker.typeToString.bind(checker)
                let calls = 0
                checker.typeToString = (...args: unknown[]) => { calls++; return original(...args) }

                await utils.typeMapForFile(file)
                const afterFirst = calls
                expect(afterFirst).toBeGreaterThan(0)
                await utils.typeMapForFile(file)
                expect(calls).toBe(afterFirst)
            })
        })

        it("reports a file when the compiler fails for every node, and recovers afterwards", async () => {
            await withUtils(async (utils, file) => {
                const expected = await utils.typeMapForFile(file)
                const fresh = await TscUtils.create([file])
                try {
                    const freshChecker = checkerOf(fresh)
                    const original = freshChecker.typeToString.bind(freshChecker)
                    freshChecker.typeToString = () => Promise.reject(new Error("connection closed"))
                    await expect(fresh.typeMapForFile(file)).rejects.toThrow("connection closed")

                    // A failed render must not be remembered as "no type" for later files.
                    freshChecker.typeToString = original
                    expect([...(await fresh.typeMapForFile(file))]).toEqual([...expected])
                } finally {
                    await fresh.close()
                }
            })
        })

        it("stops retrying node by node once failures pile up", async () => {
            await withUtils(async (utils, file) => {
                const checker = checkerOf(utils)
                let calls = 0
                checker.getTypeAtLocation = () => { calls++; return Promise.reject(new Error("gone")) }

                await expect(utils.typeMapForFile(file)).rejects.toThrow("gone")
                // one batch call plus at most a bounded number of single-node retries
                expect(calls).toBeLessThan(50)
            })
        })
    })

    it("renders type aliases from other modules by name, without import() qualifiers or absolute paths", async () => {
        await withTmpDir(async (tmpDir) => {
            const use = [
                'import {DeepPartial, Options} from "./common/DeepPartial"',
                "export function f<K, V>(m: Map<DeepPartial<K>, DeepPartial<V>>, o: Options) {",
                "    const x = m",
                "    return o",
                "}",
                "",
            ].join("\n")
            writeFiles(tmpDir, [
                {
                    name: "common/DeepPartial.ts",
                    code: [
                        "export type DeepPartial<T> = T | (T extends Array<infer U> ? DeepPartial<U>[] : { [K in keyof T]?: DeepPartial<T[K]> })",
                        "export interface Options { name: string }",
                        "",
                    ].join("\n"),
                },
                {name: "use.ts", code: use},
            ])
            const useFile = path.join(tmpDir, "use.ts")
            const utils = await TscUtils.create([useFile, path.join(tmpDir, "common/DeepPartial.ts")])
            try {
                const map = await utils.typeMapForFile(useFile)
                const start = use.indexOf("x = m")
                expect(map.get(encodePos(start, start + 1))).toBe("Map<DeepPartial<K>, DeepPartial<V>>")
                for (const value of map.values()) {
                    expect(value).not.toContain("import(")
                    expect(value).not.toContain(tmpDir)
                }
            } finally {
                await utils.close()
            }
        })
    })

    describe("CommonJS modules", () => {
        const util = "function a() { return 1 }\nmodule.exports = { a, b: 2 }\n"
        const user = 'const util = require("./util")\nutil.a()\nexports.extra = 1\n'
        const named = "exports.helper = function () { return 1 }\n"
        const consumer = 'const named = require("./named")\n'

        async function typeMaps(run: (maps: {util: TypeMap, user: TypeMap, consumer: TypeMap}, dir: string) => void): Promise<void> {
            await withTmpDir(async (tmpDir) => {
                writeFiles(tmpDir, [
                    {name: "util.js", code: util},
                    {name: "user.js", code: user},
                    {name: "named.js", code: named},
                    {name: "consumer.js", code: consumer},
                ])
                const abs = (name: string): string => path.join(tmpDir, name)
                const utils = await TscUtils.create(["util.js", "user.js", "named.js", "consumer.js"].map(abs))
                try {
                    await run({
                        util: await utils.typeMapForFile(abs("util.js")),
                        user: await utils.typeMapForFile(abs("user.js")),
                        consumer: await utils.typeMapForFile(abs("consumer.js")),
                    }, tmpDir)
                } finally {
                    await utils.close()
                }
            })
        }
        const typeAt = (map: TypeMap, code: string, needle: string, nth = 0): string | undefined => {
            let from = -1
            for (let i = 0; i <= nth; i++) from = code.indexOf(needle, from + 1)
            return map.get(encodePos(from, from + needle.length))
        }

        it("types require() of a `module.exports = {...}` module as that module", async () => {
            await typeMaps(({user}, dir) => {
                const expected = `typeof import("${dir.replaceAll("\\", "/")}/util")`
                expect(typeAt(user, user_code(), 'require("./util")')).toBe(expected)
                expect(typeAt(user, user_code(), "util", 2)).toBe(expected)
            })
        })

        it("types exports and module.exports inside such a module as that module, but not the object literal", async () => {
            await typeMaps(({util: map}, dir) => {
                const expected = `typeof import("${dir.replaceAll("\\", "/")}/util")`
                expect(typeAt(map, util, "module.exports")).toBe(expected)
                expect(typeAt(map, util, "module.exports = { a, b: 2 }")).toBe(expected)
                expect(typeAt(map, util, "{ a, b: 2 }")).toBe("{ a: () => number; b: number; }")
            })
        })

        it("leaves modules that assign exports.x untouched", async () => {
            await typeMaps(({consumer}, dir) => {
                expect(typeAt(consumer, consumer_code(), 'require("./named")')).toBe(`typeof import("${dir.replaceAll("\\", "/")}/named")`)
            })
        })

        function user_code(): string { return user }
        function consumer_code(): string { return consumer }
    })
})
