import { Server } from "@modelcontextprotocol/sdk/server";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { ReplicationOutcome } from "@vrtmrz/livesync-commonlib/replication";
import type { Gateway } from "@/apps/restapi/s3/gateway";
import { binaryView } from "@/apps/restapi/s3/binary";
import { LISTING_MAX_KEYS_CAP, type GatewayResult, type ListingEntry } from "@/apps/restapi/s3/gatewayPolicy";
import {
    MCP_FIND_NOTE_DEFAULT_MAX_RESULTS,
    MCP_RECENT_NOTES_DEFAULT_LIMIT,
    MCP_SEARCH_DEFAULT_MAX_MATCHES,
    MCP_SEARCH_DEFAULT_MAX_MATCHES_PER_NOTE,
    MCP_SEARCH_LINE_MAX_CHARS,
    capItems,
    canReadDirectory,
    canReadPath,
    canWritePath,
    filterNotePaths,
    filterReadablePaths,
    filterRowsByReadPermission,
    filterSearchMatches,
    isNotePath,
    normalizeDirectoryInput,
    normalizeVaultPathInput,
    pathContainsSubstring,
    sortByModifiedTimeDesc,
    sortByPath,
    sortByPathKey,
    truncateMatchLine,
    type McpPathPermissions,
} from "./mcpPolicy";
import { addBoardItem, listBoardItems, moveBoardItems, parseBoard, serializeBoard } from "./mcpKanban";

/**
 * The MCP tool layer: the eleven admitted tool definitions and their thin
 * handlers over the gateway. It holds no policy of its own beyond delegating
 * to the policy pure functions (mcpPolicy), the kanban board parser
 * (mcpKanban), and the result-shaping rules: parameter validation, permission
 * checks, gateway calls, and result shaping. The wire adapter (mcpAdapter)
 * mounts these tools and checks the bearer token; it holds no policy either.
 *
 * Every gateway call passes undefined as the bucket: the surface has no bucket
 * concept, so it is served for every remote kind.
 */

/** The compile-time package version, injected by the build; undefined outside it. */
declare const PACKAGE_VERSION: string | undefined;

/** What the tools need: the shared gateway and the surface's path permissions. */
export interface McpToolContext {
    readonly gateway: Gateway;
    readonly permissions: McpPathPermissions;
}

type ToolArguments = Record<string, unknown>;

type ToolHandler = (args: ToolArguments, context: McpToolContext) => Promise<CallToolResult>;

/** A successful tool result: the JSON-shaped value as its text content. */
function toolResult(value: unknown): CallToolResult {
    return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}

/** A tool error: a stable error name and the detail which preserves the cause. */
function toolError(error: string, detail: string): CallToolResult {
    return { content: [{ type: "text", text: JSON.stringify({ error, detail }) }], isError: true };
}

/** Map a failed gateway result onto a tool error, preserving the typed reason and the detail. */
function gatewayFailure(result: Extract<GatewayResult<unknown>, { ok: false }>): CallToolResult {
    return toolError(result.reason, result.detail ?? "The gateway reported no detail.");
}

function permissionDeniedForPath(vaultPath: string): CallToolResult {
    return toolError("permission-denied", `The path '${vaultPath}' is outside the configured MCP whitelist.`);
}

function permissionDeniedForDirectory(directory: string): CallToolResult {
    const scope = directory === "" ? "The Vault root" : `The directory '${directory}'`;
    return toolError("permission-denied", `${scope} is outside the configured MCP whitelist.`);
}

function invalidPathArgument(rawPath: string): CallToolResult {
    return toolError("invalid-path", `The path '${rawPath}' is not a valid Vault path.`);
}

function invalidDirectoryArgument(rawDirectory: string): CallToolResult {
    return toolError("invalid-directory", `The directory '${rawDirectory}' is not a valid Vault directory.`);
}

function notANote(vaultPath: string): CallToolResult {
    return toolError("not-a-note", `The path '${vaultPath}' does not name a note. The note tools work on text files of the known-extension list; use read_binary_file for other files.`);
}

function absentNote(vaultPath: string): CallToolResult {
    return toolError("not-found", `The file '${vaultPath}' does not exist. The note tools never create a file; a typo in a path must not silently create a note.`);
}

/** Strip the surrounding quotes of an ETag, which is the revision on the wire. */
function unquoteETag(etag: string): string {
    return etag.replace(/^"(.*)"$/u, "$1");
}

/** The outcome of reading one tool argument. */
type ArgumentRead<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly message: string };

function invalidArgument(name: string, expectation: string): ArgumentRead<never> {
    return { ok: false, message: `The argument '${name}' ${expectation}.` };
}

/** Read a required string argument; the empty string is admitted unless `nonEmpty` is set. */
function requiredStringArgument(args: ToolArguments, name: string, options?: { readonly nonEmpty?: boolean }): ArgumentRead<string> {
    const value = args[name];
    if (typeof value !== "string") return invalidArgument(name, "is required and must be a string");
    if (options?.nonEmpty === true && value === "") return invalidArgument(name, "must not be empty");
    return { ok: true, value };
}

/** Read an optional string argument. */
function optionalStringArgument(args: ToolArguments, name: string): ArgumentRead<string | undefined> {
    const value = args[name];
    if (value === undefined) return { ok: true, value: undefined };
    if (typeof value !== "string") return invalidArgument(name, "must be a string");
    return { ok: true, value };
}

/** Read an optional integer argument, falling back to the default. */
function optionalIntegerArgument(args: ToolArguments, name: string, fallback: number, minimum: number): ArgumentRead<number> {
    const value = args[name];
    if (value === undefined) return { ok: true, value: fallback };
    if (typeof value !== "number" || !Number.isInteger(value) || value < minimum) {
        return { ok: false, message: `The argument '${name}' must be a whole number of at least ${minimum}.` };
    }
    return { ok: true, value };
}

/** Read an optional boolean argument, falling back to the default. */
function optionalBooleanArgument(args: ToolArguments, name: string, fallback: boolean): ArgumentRead<boolean> {
    const value = args[name];
    if (value === undefined) return { ok: true, value: fallback };
    if (typeof value !== "boolean") return invalidArgument(name, "must be a boolean");
    return { ok: true, value };
}

/**
 * Read a required array-of-integers argument. The shape check is the argument
 * layer's; emptiness, duplicates, and existence are board policy, decided by
 * the kanban board parser.
 */
function requiredIntegerArrayArgument(args: ToolArguments, name: string): ArgumentRead<number[]> {
    const value = args[name];
    if (!Array.isArray(value)) return invalidArgument(name, "is required and must be a list of whole numbers");
    const numbers: number[] = [];
    for (const entry of value) {
        if (typeof entry !== "number" || !Number.isInteger(entry)) {
            return { ok: false, message: `The argument '${name}' must be a list of whole numbers.` };
        }
        numbers.push(entry);
    }
    return { ok: true, value: numbers };
}

/**
 * List every document beneath a prefix, paginating through the gateway's
 * continuation tokens until the listing is exhausted. Each page costs one
 * synchronisation: the tools answer from the remote's current state, and
 * correctness comes before performance.
 */
async function listAllDocuments(gateway: Gateway, prefix: string): Promise<GatewayResult<ListingEntry[]>> {
    const entries: ListingEntry[] = [];
    let continuationToken: string | undefined = undefined;
    let lastSync: ReplicationOutcome | undefined = undefined;
    for (;;) {
        const page = await gateway.listObjects(undefined, { prefix, maxKeys: LISTING_MAX_KEYS_CAP, continuationToken });
        if (!page.ok) return page;
        lastSync = page.sync;
        entries.push(...page.value.entries);
        // The aggregated result carries the last page's synchronisation
        // outcome: the listing reflects the remote's state as of that sync.
        if (!page.value.isTruncated || page.value.nextContinuationToken === undefined) {
            return { ok: true, value: entries, sync: lastSync };
        }
        // The gateway's continuation token always points strictly past the
        // returned entries; a repeated token would mean a stalled listing.
        if (page.value.nextContinuationToken === continuationToken) {
            return { ok: true, value: entries, sync: lastSync };
        }
        continuationToken = page.value.nextContinuationToken;
    }
}

// The eleven handlers, one per admitted tool. Creating notes, moving, renaming,
// and deleting are deliberately absent: the note tools refuse absent files, so
// an agent cannot bootstrap a new note through this surface.

async function findNote(args: ToolArguments, context: McpToolContext): Promise<CallToolResult> {
    const query = requiredStringArgument(args, "query", { nonEmpty: true });
    if (!query.ok) return toolError("invalid-arguments", query.message);
    const maxResults = optionalIntegerArgument(args, "maxResults", MCP_FIND_NOTE_DEFAULT_MAX_RESULTS, 1);
    if (!maxResults.ok) return toolError("invalid-arguments", maxResults.message);

    const listed = await listAllDocuments(context.gateway, "");
    if (!listed.ok) return gatewayFailure(listed);
    const paths = filterReadablePaths(filterNotePaths(listed.value.map((entry) => entry.key)), context.permissions)
        .filter((vaultPath) => pathContainsSubstring(vaultPath, query.value));
    return toolResult({ paths: capItems(sortByPath(paths), maxResults.value) });
}

async function readNote(args: ToolArguments, context: McpToolContext): Promise<CallToolResult> {
    const pathArgument = requiredStringArgument(args, "path");
    if (!pathArgument.ok) return toolError("invalid-arguments", pathArgument.message);
    const vaultPath = normalizeVaultPathInput(pathArgument.value);
    if (vaultPath === undefined) return invalidPathArgument(pathArgument.value);
    if (!canReadPath(context.permissions, vaultPath)) return permissionDeniedForPath(vaultPath);
    if (!isNotePath(vaultPath)) return notANote(vaultPath);

    const content = await context.gateway.getObject(undefined, vaultPath);
    if (!content.ok) return gatewayFailure(content);
    return toolResult({
        path: vaultPath,
        revision: content.value.revision,
        size: content.value.size,
        mtime: content.value.mtime,
        content: content.value.body.toString("utf-8"),
    });
}

async function readBinaryFile(args: ToolArguments, context: McpToolContext): Promise<CallToolResult> {
    const pathArgument = requiredStringArgument(args, "path");
    if (!pathArgument.ok) return toolError("invalid-arguments", pathArgument.message);
    const vaultPath = normalizeVaultPathInput(pathArgument.value);
    if (vaultPath === undefined) return invalidPathArgument(pathArgument.value);
    if (!canReadPath(context.permissions, vaultPath)) return permissionDeniedForPath(vaultPath);

    const content = await context.gateway.getObject(undefined, vaultPath);
    if (!content.ok) return gatewayFailure(content);
    return toolResult({
        path: vaultPath,
        revision: content.value.revision,
        size: content.value.size,
        mtime: content.value.mtime,
        contentBase64: content.value.body.toString("base64"),
    });
}

async function appendNote(args: ToolArguments, context: McpToolContext): Promise<CallToolResult> {
    const pathArgument = requiredStringArgument(args, "path");
    if (!pathArgument.ok) return toolError("invalid-arguments", pathArgument.message);
    const contentArgument = requiredStringArgument(args, "content");
    if (!contentArgument.ok) return toolError("invalid-arguments", contentArgument.message);
    const vaultPath = normalizeVaultPathInput(pathArgument.value);
    if (vaultPath === undefined) return invalidPathArgument(pathArgument.value);
    if (!canWritePath(context.permissions, vaultPath)) return permissionDeniedForPath(vaultPath);
    if (!isNotePath(vaultPath)) return notANote(vaultPath);

    // Read the existing content and its revision, then append in one verified
    // write with the read revision as If-Match: a racing change fails the
    // write cleanly, with the remote's state standing. The exact bytes are
    // appended — no newline normalisation.
    const existing = await context.gateway.getObject(undefined, vaultPath);
    if (!existing.ok) {
        if (existing.reason === "not-found") return absentNote(vaultPath);
        return gatewayFailure(existing);
    }
    // The binaryView conversion follows the established pattern for Node's
    // typed-array friction: Buffer is not directly assignable to the
    // typed-array views the concatenation signature expects.
    const appended = Buffer.concat([binaryView(existing.value.body), binaryView(Buffer.from(contentArgument.value, "utf-8"))]);
    const written = await context.gateway.putObject(undefined, vaultPath, appended, {
        ifMatch: { wildcard: false, revisions: [existing.value.revision] },
    });
    if (!written.ok) return gatewayFailure(written);
    return toolResult({ path: vaultPath, revision: unquoteETag(written.value.etag) });
}

async function editNote(args: ToolArguments, context: McpToolContext): Promise<CallToolResult> {
    const pathArgument = requiredStringArgument(args, "path");
    if (!pathArgument.ok) return toolError("invalid-arguments", pathArgument.message);
    const contentArgument = requiredStringArgument(args, "content");
    if (!contentArgument.ok) return toolError("invalid-arguments", contentArgument.message);
    const expectedRevisionArgument = optionalStringArgument(args, "expectedRevision");
    if (!expectedRevisionArgument.ok) return toolError("invalid-arguments", expectedRevisionArgument.message);
    const vaultPath = normalizeVaultPathInput(pathArgument.value);
    if (vaultPath === undefined) return invalidPathArgument(pathArgument.value);
    if (!canWritePath(context.permissions, vaultPath)) return permissionDeniedForPath(vaultPath);
    if (!isNotePath(vaultPath)) return notANote(vaultPath);

    // The existence check refuses absent files; the expected revision, when
    // given, is the If-Match condition of the single verified write.
    const head = await context.gateway.headObject(undefined, vaultPath);
    if (!head.ok) {
        if (head.reason === "not-found") return absentNote(vaultPath);
        return gatewayFailure(head);
    }
    const options =
        expectedRevisionArgument.value === undefined
            ? undefined
            : { ifMatch: { wildcard: false, revisions: [expectedRevisionArgument.value] } };
    const written = await context.gateway.putObject(undefined, vaultPath, Buffer.from(contentArgument.value, "utf-8"), options);
    if (!written.ok) return gatewayFailure(written);
    return toolResult({ path: vaultPath, revision: unquoteETag(written.value.etag) });
}

async function searchNoteContent(args: ToolArguments, context: McpToolContext): Promise<CallToolResult> {
    const directoryArgument = requiredStringArgument(args, "directory");
    if (!directoryArgument.ok) return toolError("invalid-arguments", directoryArgument.message);
    const queryArgument = requiredStringArgument(args, "query", { nonEmpty: true });
    if (!queryArgument.ok) return toolError("invalid-arguments", queryArgument.message);
    const caseSensitiveArgument = optionalBooleanArgument(args, "caseSensitive", false);
    if (!caseSensitiveArgument.ok) return toolError("invalid-arguments", caseSensitiveArgument.message);
    const maxMatchesPerNoteArgument = optionalIntegerArgument(args, "maxMatchesPerNote", MCP_SEARCH_DEFAULT_MAX_MATCHES_PER_NOTE, 0);
    if (!maxMatchesPerNoteArgument.ok) return toolError("invalid-arguments", maxMatchesPerNoteArgument.message);
    const maxMatchesArgument = optionalIntegerArgument(args, "maxMatches", MCP_SEARCH_DEFAULT_MAX_MATCHES, 0);
    if (!maxMatchesArgument.ok) return toolError("invalid-arguments", maxMatchesArgument.message);

    const directory = normalizeDirectoryInput(directoryArgument.value);
    if (directory === undefined) return invalidDirectoryArgument(directoryArgument.value);
    // The directory is the operation's scope: a directory outside the
    // effective read permission is refused clearly, so an empty result never
    // masquerades as a permission failure.
    if (!canReadDirectory(context.permissions, directory)) return permissionDeniedForDirectory(directory);

    const searched = await context.gateway.searchContent(undefined, {
        query: queryArgument.value,
        caseSensitive: caseSensitiveArgument.value,
        maxMatches: maxMatchesArgument.value,
    });
    if (!searched.ok) return gatewayFailure(searched);

    // The gateway's bound is the total; the per-file cap and the note and
    // permission filters are MCP-surface policy applied here. Long matched
    // lines are truncated.
    const matches = filterSearchMatches(searched.value.matches, {
        directory,
        permissions: context.permissions,
        maxMatchesPerNote: maxMatchesPerNoteArgument.value,
    }).map((match) => ({ path: match.path, line: match.line, text: truncateMatchLine(match.text, MCP_SEARCH_LINE_MAX_CHARS) }));
    return toolResult({ matches });
}

async function listVault(args: ToolArguments, context: McpToolContext): Promise<CallToolResult> {
    const directoryArgument = requiredStringArgument(args, "directory");
    if (!directoryArgument.ok) return toolError("invalid-arguments", directoryArgument.message);
    const directory = normalizeDirectoryInput(directoryArgument.value);
    if (directory === undefined) return invalidDirectoryArgument(directoryArgument.value);
    if (!canReadDirectory(context.permissions, directory)) return permissionDeniedForDirectory(directory);

    const prefix = directory === "" ? "" : `${directory}/`;
    const listed = await listAllDocuments(context.gateway, prefix);
    if (!listed.ok) return gatewayFailure(listed);
    // Every file under the directory is listed, binaries included; the
    // row-level permission filter keeps the results fenced.
    const entries = sortByPathKey(
        filterRowsByReadPermission(
            listed.value.map((entry) => ({ path: entry.key, size: entry.size, mtime: entry.mtime })),
            context.permissions
        )
    );
    return toolResult({ entries });
}

async function recentNotes(args: ToolArguments, context: McpToolContext): Promise<CallToolResult> {
    const limitArgument = optionalIntegerArgument(args, "limit", MCP_RECENT_NOTES_DEFAULT_LIMIT, 1);
    if (!limitArgument.ok) return toolError("invalid-arguments", limitArgument.message);

    const listed = await listAllDocuments(context.gateway, "");
    if (!listed.ok) return gatewayFailure(listed);
    const notes = sortByModifiedTimeDesc(
        filterRowsByReadPermission(
            listed.value
                .filter((entry) => isNotePath(entry.key))
                .map((entry) => ({ path: entry.key, size: entry.size, mtime: entry.mtime })),
            context.permissions
        )
    );
    return toolResult({ notes: capItems(notes, limitArgument.value) });
}

async function kanbanListItems(args: ToolArguments, context: McpToolContext): Promise<CallToolResult> {
    const pathArgument = requiredStringArgument(args, "path");
    if (!pathArgument.ok) return toolError("invalid-arguments", pathArgument.message);
    const archiveArgument = optionalBooleanArgument(args, "archive", false);
    if (!archiveArgument.ok) return toolError("invalid-arguments", archiveArgument.message);
    const vaultPath = normalizeVaultPathInput(pathArgument.value);
    if (vaultPath === undefined) return invalidPathArgument(pathArgument.value);
    if (!canReadPath(context.permissions, vaultPath)) return permissionDeniedForPath(vaultPath);
    if (!isNotePath(vaultPath)) return notANote(vaultPath);

    // The listing answers from the remote's current state: the gateway
    // synchronises before the read, and the parser refuses a note which is
    // not a board rather than masquerading as an empty board.
    const content = await context.gateway.getObject(undefined, vaultPath);
    if (!content.ok) {
        if (content.reason === "not-found") return absentNote(vaultPath);
        return gatewayFailure(content);
    }
    const parsed = parseBoard(content.value.body.toString("utf-8"));
    if (!parsed.ok) return toolError("not-a-board", parsed.detail);
    return toolResult({ path: vaultPath, items: listBoardItems(parsed.value, archiveArgument.value) });
}

async function kanbanAddItem(args: ToolArguments, context: McpToolContext): Promise<CallToolResult> {
    const pathArgument = requiredStringArgument(args, "path");
    if (!pathArgument.ok) return toolError("invalid-arguments", pathArgument.message);
    const textArgument = requiredStringArgument(args, "text");
    if (!textArgument.ok) return toolError("invalid-arguments", textArgument.message);
    const columnArgument = optionalStringArgument(args, "column_name");
    if (!columnArgument.ok) return toolError("invalid-arguments", columnArgument.message);
    const prependArgument = optionalBooleanArgument(args, "prepend", false);
    if (!prependArgument.ok) return toolError("invalid-arguments", prependArgument.message);
    const vaultPath = normalizeVaultPathInput(pathArgument.value);
    if (vaultPath === undefined) return invalidPathArgument(pathArgument.value);
    if (!canWritePath(context.permissions, vaultPath)) return permissionDeniedForPath(vaultPath);
    if (!isNotePath(vaultPath)) return notANote(vaultPath);

    // The read-modify-write shape `append_note` established: read the content
    // and its revision, mutate, then write with the read revision as the
    // internal If-Match. A racing change fails the write cleanly, with the
    // remote's state standing.
    const existing = await context.gateway.getObject(undefined, vaultPath);
    if (!existing.ok) {
        if (existing.reason === "not-found") return absentNote(vaultPath);
        return gatewayFailure(existing);
    }
    const parsed = parseBoard(existing.value.body.toString("utf-8"));
    if (!parsed.ok) return toolError("not-a-board", parsed.detail);
    // The column defaults to the board's first column: a parameter default,
    // not board policy.
    const columnName = columnArgument.value ?? parsed.value.columns[0].name;
    const mutated = addBoardItem(parsed.value, columnName, textArgument.value, prependArgument.value);
    if (!mutated.ok) return toolError("invalid-arguments", mutated.detail);
    const written = await context.gateway.putObject(undefined, vaultPath, Buffer.from(serializeBoard(mutated.value), "utf-8"), {
        ifMatch: { wildcard: false, revisions: [existing.value.revision] },
    });
    if (!written.ok) return gatewayFailure(written);
    // The refreshed listing is computed from the mutated in-memory state: the
    // verified write already carries the bytes upstream, and a re-read would
    // cost another full synchronisation and add nothing. Mutation answers
    // hide archive items regardless.
    return toolResult({ path: vaultPath, items: listBoardItems(mutated.value, false) });
}

async function kanbanMoveItem(args: ToolArguments, context: McpToolContext): Promise<CallToolResult> {
    const pathArgument = requiredStringArgument(args, "path");
    if (!pathArgument.ok) return toolError("invalid-arguments", pathArgument.message);
    const numbersArgument = requiredIntegerArrayArgument(args, "numbers");
    if (!numbersArgument.ok) return toolError("invalid-arguments", numbersArgument.message);
    const columnArgument = requiredStringArgument(args, "column_name");
    if (!columnArgument.ok) return toolError("invalid-arguments", columnArgument.message);
    const prependArgument = optionalBooleanArgument(args, "prepend", false);
    if (!prependArgument.ok) return toolError("invalid-arguments", prependArgument.message);
    const vaultPath = normalizeVaultPathInput(pathArgument.value);
    if (vaultPath === undefined) return invalidPathArgument(pathArgument.value);
    if (!canWritePath(context.permissions, vaultPath)) return permissionDeniedForPath(vaultPath);
    if (!isNotePath(vaultPath)) return notANote(vaultPath);

    const existing = await context.gateway.getObject(undefined, vaultPath);
    if (!existing.ok) {
        if (existing.reason === "not-found") return absentNote(vaultPath);
        return gatewayFailure(existing);
    }
    const parsed = parseBoard(existing.value.body.toString("utf-8"));
    if (!parsed.ok) return toolError("not-a-board", parsed.detail);
    const mutated = moveBoardItems(parsed.value, numbersArgument.value, columnArgument.value, prependArgument.value);
    if (!mutated.ok) return toolError("invalid-arguments", mutated.detail);
    const written = await context.gateway.putObject(undefined, vaultPath, Buffer.from(serializeBoard(mutated.value), "utf-8"), {
        ifMatch: { wildcard: false, revisions: [existing.value.revision] },
    });
    if (!written.ok) return gatewayFailure(written);
    return toolResult({ path: vaultPath, items: listBoardItems(mutated.value, false) });
}

// The eleven admitted tool definitions: the binding contract, with snake_case
// parameter names. The schemas are plain JSON Schema; the tool layer validates
// the arguments itself and answers a typed error.

interface McpToolDefinition {
    readonly name: string;
    readonly description: string;
    readonly inputSchema: {
        readonly type: "object";
        readonly properties: Record<string, unknown>;
        readonly required?: string[];
    };
    readonly annotations?: { readonly readOnlyHint?: boolean };
}

const MCP_TOOL_DEFINITIONS: McpToolDefinition[] = [
    {
        name: "find_note",
        description: "Find notes by a case-insensitive substring of their full Vault path. Returns up to maxResults note paths, sorted by path. Internal documents and deleted files are never listed.",
        inputSchema: {
            type: "object",
            properties: {
                query: { type: "string", description: "The case-insensitive substring to match against the full Vault path." },
                maxResults: { type: "integer", minimum: 1, default: MCP_FIND_NOTE_DEFAULT_MAX_RESULTS, description: "The maximum number of paths to return. Defaults to 50." },
            },
            required: ["query"],
        },
        annotations: { readOnlyHint: true },
    },
    {
        name: "read_note",
        description: "Read the text content of a note, together with its revision, size, and modification time. Refuses paths which do not name a note; use read_binary_file for other files.",
        inputSchema: {
            type: "object",
            properties: {
                path: { type: "string", description: "The Vault-relative path of the note." },
            },
            required: ["path"],
        },
        annotations: { readOnlyHint: true },
    },
    {
        name: "read_binary_file",
        description: "Read any file as base64, together with its revision, size, and modification time. Not subject to the note-extension list.",
        inputSchema: {
            type: "object",
            properties: {
                path: { type: "string", description: "The Vault-relative path of the file." },
            },
            required: ["path"],
        },
        annotations: { readOnlyHint: true },
    },
    {
        name: "append_note",
        description: "Append the exact content given to the end of an existing note, without modifying what is already there and without newline normalisation. Refuses absent files; never creates a note.",
        inputSchema: {
            type: "object",
            properties: {
                path: { type: "string", description: "The Vault-relative path of the existing note." },
                content: { type: "string", description: "The exact content to append." },
            },
            required: ["path", "content"],
        },
    },
    {
        name: "edit_note",
        description: "Replace a note's content in one verified write, which succeeds completely or fails completely. Refuses absent files; never creates a note. Pass expectedRevision for optimistic concurrency against a stale read.",
        inputSchema: {
            type: "object",
            properties: {
                path: { type: "string", description: "The Vault-relative path of the existing note." },
                content: { type: "string", description: "The full replacement content." },
                expectedRevision: { type: "string", description: "The revision the note must stand at; a racing change fails the write cleanly." },
            },
            required: ["path", "content"],
        },
    },
    {
        name: "search_note_content",
        description: "Search note content for a literal substring within a directory. Case-insensitive by default. Each match carries the path, the 1-based line number, and the matched line. The root directory '/' searches the whole Vault.",
        inputSchema: {
            type: "object",
            properties: {
                directory: { type: "string", description: "The directory to search; '/' for the whole Vault." },
                query: { type: "string", description: "The literal substring to search for; regular expressions are not admitted." },
                caseSensitive: { type: "boolean", default: false, description: "Whether the match is case-sensitive. Defaults to false." },
                maxMatchesPerNote: { type: "integer", minimum: 0, default: MCP_SEARCH_DEFAULT_MAX_MATCHES_PER_NOTE, description: "The maximum number of matches returned per file. Defaults to 20." },
                maxMatches: { type: "integer", minimum: 0, default: MCP_SEARCH_DEFAULT_MAX_MATCHES, description: "The total maximum number of matches across all files. Defaults to 200." },
            },
            required: ["directory", "query"],
        },
        annotations: { readOnlyHint: true },
    },
    {
        name: "list_vault",
        description: "Recursively list every file under a directory, including binaries, with each file's size and modification time. The root directory '/' lists the whole Vault.",
        inputSchema: {
            type: "object",
            properties: {
                directory: { type: "string", description: "The directory to list; '/' for the whole Vault." },
            },
            required: ["directory"],
        },
        annotations: { readOnlyHint: true },
    },
    {
        name: "recent_notes",
        description: "List the most recently modified notes, sorted by modification time descending, each with its size and modification time.",
        inputSchema: {
            type: "object",
            properties: {
                limit: { type: "integer", minimum: 1, default: MCP_RECENT_NOTES_DEFAULT_LIMIT, description: "The maximum number of notes to return. Defaults to 25." },
            },
        },
        annotations: { readOnlyHint: true },
    },
    {
        name: "kanban_list_items",
        description: "List the items of a kanban board note, each with its number, its column name, and its text. Archive column items are hidden by default; set archive to include them. Item numbers are positional and shift after every mutation, so list the board again after a mutation to act on the current numbers. Refuses a note which is not a board, and absent files.",
        inputSchema: {
            type: "object",
            properties: {
                path: { type: "string", description: "The Vault-relative path of the board note." },
                archive: { type: "boolean", default: false, description: "Whether to include the Archive column's items. Defaults to false." },
            },
            required: ["path"],
        },
        annotations: { readOnlyHint: true },
    },
    {
        name: "kanban_add_item",
        description: "Add an item to a kanban board note in one verified write. The item lands in the named column, or in the board's first column when column_name is omitted; prepend places it above the column's existing items. An item written into a complete column is checked. Answers with the refreshed item listing; item numbers are ephemeral and shift after every mutation, so list the board again before a second mutation.",
        inputSchema: {
            type: "object",
            properties: {
                path: { type: "string", description: "The Vault-relative path of the board note." },
                text: { type: "string", description: "The item's text; must not be empty." },
                column_name: { type: "string", description: "The target column's name, matched case-insensitively. Defaults to the board's first column." },
                prepend: { type: "boolean", default: false, description: "Whether to insert the item above the column's existing items. Defaults to false." },
            },
            required: ["path", "text"],
        },
    },
    {
        name: "kanban_move_item",
        description: "Move one or more items to another column of a kanban board note in a single verified write. numbers is always a list of integers, even for a single-item move. Moved items are re-rendered to match the target column, and prepend places them above the target column's existing items. Answers with the refreshed item listing; item numbers are ephemeral and shift after every mutation, so call kanban_list_items again before a second mutation.",
        inputSchema: {
            type: "object",
            properties: {
                path: { type: "string", description: "The Vault-relative path of the board note." },
                numbers: { type: "array", items: { type: "integer" }, description: "The item numbers to move; even a single-item move passes a one-element list." },
                column_name: { type: "string", description: "The target column's name, matched case-insensitively." },
                prepend: { type: "boolean", default: false, description: "Whether to place the moved items above the target column's existing items. Defaults to false." },
            },
            required: ["path", "numbers", "column_name"],
        },
    },
];

const MCP_TOOL_HANDLERS: Readonly<Record<string, ToolHandler>> = {
    find_note: findNote,
    read_note: readNote,
    read_binary_file: readBinaryFile,
    append_note: appendNote,
    edit_note: editNote,
    search_note_content: searchNoteContent,
    list_vault: listVault,
    recent_notes: recentNotes,
    kanban_list_items: kanbanListItems,
    kanban_add_item: kanbanAddItem,
    kanban_move_item: kanbanMoveItem,
};

/**
 * Build the MCP server over the tool context. The server is created per
 * request: the surface is stateless Streamable HTTP, so every request gets a
 * fresh transport and server, and no session state is held between them.
 */
export function createMcpToolServer(context: McpToolContext): Server {
    const server = new Server(
        { name: "self-hosted-livesync-mcp", version: typeof PACKAGE_VERSION === "string" ? PACKAGE_VERSION : "0.0.0" },
        { capabilities: { tools: {} } }
    );
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: MCP_TOOL_DEFINITIONS }));
    server.setRequestHandler(CallToolRequestSchema, async (request) => {
        const { name, arguments: args } = request.params;
        const handler = MCP_TOOL_HANDLERS[name];
        if (handler === undefined) {
            const admitted = MCP_TOOL_DEFINITIONS.map((tool) => tool.name).join(", ");
            return toolError("unknown-tool", `The tool '${name}' is not admitted. The surface admits exactly: ${admitted}.`);
        }
        return handler(args ?? {}, context);
    });
    return server;
}