import * as Defaults from "./Defaults"
import {resolveTscExe} from "./TscRuntime"

import {API, SignatureKind, SymbolFlags, TypeFlags, type Checker, type Program, type Signature, type Type} from "typescript/async"
import {SyntaxKind, type Node} from "typescript/ast"
import * as is from "typescript/ast/is"

/** Source extensions that TypeScript omits from `import("...")` module specifiers. */
const MODULE_EXTENSION = /\.[cm]?[jt]sx?$/

export type TypeMap = Map<number, string>

// Packs (start, end) positions into a single number key.
// Using a Map<number, string> avoids per-entry string allocation; at the scale of a full
// TypeMap (one entry per AST node), packed doubles (~12B each) are ~4x cheaper than
// equivalent "start:end" strings (~50B each) and avoid the N inner-Map overhead of a
// nested Map<number, Map<number, string>>.
//
// POS_SHIFT = 2^26: supports positions up to 64MB per file.
// The MAX_FILE_SIZE_BYTES guard in FileUtils ensures this assumption holds; the
// invariant check below catches future drift if either constant is bumped.
const POS_SHIFT = 0x4000000

if (Defaults.MAX_FILE_SIZE_BYTES >= POS_SHIFT) {
    throw new Error(
        `Invariant violated: MAX_FILE_SIZE_BYTES (${Defaults.MAX_FILE_SIZE_BYTES}) must be < POS_SHIFT (${POS_SHIFT})`
        + ` so that encodePos/decodePos round-trip correctly`,
    )
}

export function encodePos(start: number, end: number): number {
    return start * POS_SHIFT + end
}
export function decodePos(key: number): [number, number] {
    const start = Math.floor(key / POS_SHIFT)
    return [start, key - start * POS_SHIFT]
}

/**
 * Utility class for working with the TypeScript compiler API.
 *
 * `TscUtils` provides methods to analyze TypeScript source files, extract type information,
 * and map AST nodes to their inferred types. It leverages the TypeScript compiler's
 * `Program` and `TypeChecker` to perform type analysis.
 *
 * Main features:
 * - Generates a map of node positions to their type strings for a given file.
 * - Safely converts TypeScript types to string representations.
 * - Identifies signature declarations and function-like nodes.
 */
export default class TscUtils {
    /** Rendered type strings by type id; ids are stable for the lifetime of the program. */
    private readonly typeStringCache = new Map<number, string | null>()
    private closed = false
    /**
     * Source file of the `module.exports = { ... }` object a type originates from, by type id; `null`
     * when the type is not such an object. See {@link moduleOfType}.
     */
    private readonly exportsModuleCache = new Map<number, string | null>()
    /** Compiler calls that failed / succeeded; lets a file fail loudly when the compiler is gone. */
    private failures = 0
    private successes = 0
    private lastError: unknown

    private constructor(
        private readonly api: API,
        private readonly program: Program,
        private readonly checker: Checker,
    ) {}

    static async create(files: string[]): Promise<TscUtils> {
        const api = new API({cwd: process.cwd(), tsserverPath: resolveTscExe()})
        try {
            const program = await api.createProgram(files, Defaults.DEFAULT_TSC_OPTIONS)
            return new TscUtils(api, program, program.getProject().checker)
        } catch (err) {
            await api.close()
            throw err
        }
    }

    /** Stops the native compiler process. Must be called once all type maps are produced. */
    async close(): Promise<void> {
        if (this.closed) return
        this.closed = true
        await this.api.close()
    }

    /**
     * Generates a map of node positions to their inferred type strings for a given source file.
     * Keys are packed (start, end) numbers (see {@link encodePos}); writers decode them on output.
     * When several nodes share a span, the last one in post-order wins, as before.
     */
    async typeMapForFile(file: string): Promise<TypeMap> {
        const sourceFile = await this.program.getSourceFile(file)
        if (!sourceFile) {
            throw new Error(`TscUtils: source file not present in program: ${file}`)
        }

        this.failures = 0
        this.successes = 0
        const nodes: Node[] = []
        const visit = (node: Node): void => {
            node.forEachChild(visit)
            if (this.shouldResolveType(node)) nodes.push(node)
        }
        visit(sourceFile)

        // Plain nodes are resolved in one batched request; signature-like nodes need extra
        // round trips and are resolved individually.
        const typeStrings: (string | null)[] = new Array(nodes.length).fill(null)
        const plainIdx: number[] = []
        const specialIdx: number[] = []
        nodes.forEach((node, i) => {
            if (this.isSignatureDeclaration(node) || is.isFunctionLike(node)) specialIdx.push(i)
            else plainIdx.push(i)
        })

        const plainTypes = await this.typesAtLocations(plainIdx.map(i => nodes[i]))
        const uniqueTypes = new Map<number, Type>()
        for (const t of plainTypes) if (t) uniqueTypes.set(t.id, t)
        await Promise.all([...uniqueTypes.values()].filter(t => !this.typeStringCache.has(t.id)).map(t => this.safeTypeToString(t)))
        await Promise.all([...uniqueTypes.values()].map(t => this.moduleOfType(t)))
        const plainStrings = plainTypes.map((t, k) => {
            if (!t) return null
            const module = this.exportsModuleCache.get(t.id)
            // The object literal itself keeps its structural type, as it did under TypeScript 6.
            if (module && nodes[plainIdx[k]].kind !== SyntaxKind.ObjectLiteralExpression) {
                return `typeof import("${module.replace(MODULE_EXTENSION, "")}")`
            }
            return this.typeStringCache.get(t.id) ?? null
        })
        plainIdx.forEach((nodeIdx, k) => { typeStrings[nodeIdx] = plainStrings[k] })

        const CHUNK = 512
        for (let c = 0; c < specialIdx.length; c += CHUNK) {
            const slice = specialIdx.slice(c, c + CHUNK)
            const results = await Promise.all(slice.map(i => this.specialNodeType(nodes[i]).catch((err) => { this.failures++; this.lastError = err; return null })))
            slice.forEach((nodeIdx, k) => { typeStrings[nodeIdx] = results[k] })
        }

        // Individual failures are tolerated (a node without a type is simply left out), but a file
        // where nothing succeeded means the compiler is gone: report it instead of writing nothing.
        if (this.failures > 0 && this.successes === 0) {
            throw this.lastError instanceof Error ? this.lastError : new Error(String(this.lastError))
        }

        const seenTypes = new Map<number, string>()
        nodes.forEach((node, i) => {
            const typeStr = typeStrings[i]
            if (typeStr !== null) seenTypes.set(encodePos(node.getStart(), node.getEnd()), typeStr)
        })
        return seenTypes
    }

    private async typesAtLocations(nodes: Node[]): Promise<(Type | undefined)[]> {
        try {
            return await this.checker.getTypeAtLocation(nodes)
        } catch (batchError) {
            // One throwing node must not cost the whole file, so retry node by node. A run of
            // consecutive failures means the problem is not a single node (for example the compiler
            // exited), and retrying every remaining node would only produce more failures.
            const MAX_CONSECUTIVE_FAILURES = 20
            const out: (Type | undefined)[] = []
            let consecutive = 0
            let anySucceeded = false
            for (const node of nodes) {
                try {
                    out.push(await this.checker.getTypeAtLocation(node))
                    anySucceeded = true
                    consecutive = 0
                } catch {
                    out.push(undefined)
                    if (++consecutive >= MAX_CONSECUTIVE_FAILURES) throw batchError
                }
            }
            if (nodes.length > 0 && !anySucceeded) throw batchError
            return out
        }
    }

    /**
     * Under TypeScript 6 the value of `require("./x")`, and `exports` / `module.exports` inside `x`,
     * was typed `typeof import("<x>")` for a module that does `module.exports = { ... }`. TypeScript 7
     * gives the object literal's own type instead, which loses the link to the module that the Joern
     * frontend relies on (it maps `import("...")` types to the module's type declaration). Recover the
     * module for such types: the type's symbol is the object literal, whose parent is the assignment
     * `module.exports = <literal>` or `exports = <literal>`.
     */
    private async moduleOfType(type: Type): Promise<string | null> {
        const known = this.exportsModuleCache.get(type.id)
        if (known !== undefined) return known
        let module: string | null = null
        if (type.flags & TypeFlags.Object) {
            try {
                const symbol = await type.getSymbol()
                if (symbol && (symbol.flags & SymbolFlags.ObjectLiteral)) {
                    const literal: Node | undefined = await symbol.declarations?.[0]?.resolve()
                    const assignment = literal?.parent
                    if (literal && assignment && is.isBinaryExpression(assignment) && assignment.right === literal) {
                        const target = assignment.left.getText()
                        if (target === "module.exports" || target === "exports") module = literal.getSourceFile().fileName
                    }
                }
            } catch {
                // Not fatal: the type keeps its structural rendering. Not cached, so a later file retries.
                return null
            }
        }
        this.exportsModuleCache.set(type.id, module)
        return module
    }

    private async specialNodeType(node: Node): Promise<string | null> {
        if (this.isSignatureDeclaration(node)) {
            const signature = await this.checker.getSignatureFromDeclaration(node)
            if (signature) {
                return this.safeTypeToString(await this.checker.getReturnTypeOfSignature(signature))
            }
            return this.safeTypeToString(await this.checker.getTypeAtLocation(node))
        }
        const funcType = await this.checker.getTypeAtLocation(node)
        const funcSignature: Signature | undefined = (await this.checker.getSignaturesOfType(funcType, SignatureKind.Call))[0]
        return funcSignature
            ? this.safeTypeToString(await this.checker.getReturnTypeOfSignature(funcSignature))
            : this.safeTypeToString(funcType)
    }

    /**
     * Renders a TS type to a Joern-friendly type string. Returns `null` when
     * the type is unhelpful (`any`-equivalent, unresolved, too long, or
     * `unknown`); the caller filters those out of the resulting `TypeMap`.
     *
     * Specific transforms (intentional Joern conventions):
     * - quoted literal types (`"foo"`, `` `bar` ``) → `string`
     * - array suffix types (`Foo[]`) → `__ecma.Array`
     */
    private async safeTypeToString(type: Type | undefined): Promise<string | null> {
        if (!type) return null
        const cached = this.typeStringCache.get(type.id)
        if (cached !== undefined) return cached
        const rendered = await this.renderType(type)
        // A failed call is not remembered: the next file gets to try again.
        if (rendered === undefined) return null
        this.typeStringCache.set(type.id, rendered)
        return rendered
    }

    /** Returns `undefined` when the compiler call itself failed, `null` when the type is filtered out. */
    private async renderType(type: Type): Promise<string | null | undefined> {
        let tpe: string
        try {
            tpe = await this.checker.typeToString(type, undefined, Defaults.DEFAULT_TSC_TYPE_OPTIONS)
        } catch (err) {
            this.failures++
            this.lastError = err
            return undefined
        }
        this.successes++
        if (tpe.length === 0) return null
        if (tpe.length > Defaults.MAX_TYPE_STRING_LENGTH) return null
        if (tpe === Defaults.UNKNOWN) return null
        if (tpe === Defaults.ANY) return null
        if (tpe.startsWith(Defaults.UNRESOLVED)) return null
        if (Defaults.STRING_REGEX.test(tpe)) return "string"
        if (Defaults.ARRAY_REGEX.test(tpe)) return "__ecma.Array"
        return tpe
    }

    private isSignatureDeclaration(node: Node): boolean {
        return is.isSetAccessorDeclaration(node) || is.isGetAccessorDeclaration(node) ||
            is.isConstructSignatureDeclaration(node) || is.isMethodDeclaration(node) ||
            is.isFunctionDeclaration(node) || is.isConstructorDeclaration(node)
    }

    private shouldResolveType(node: Node): boolean {
        const k = node.kind
        if (k === SyntaxKind.SourceFile) return false
        if (k === SyntaxKind.EndOfFile) return false
        if (k === SyntaxKind.SyntaxList) return false
        if (k >= SyntaxKind.FirstKeyword && k <= SyntaxKind.LastKeyword) return false
        if (k >= SyntaxKind.FirstPunctuation && k <= SyntaxKind.LastPunctuation) return false
        if (k === SyntaxKind.Decorator) return false
        if (k >= SyntaxKind.FirstStatement && k <= SyntaxKind.LastStatement) return false
        return true
    }
}
