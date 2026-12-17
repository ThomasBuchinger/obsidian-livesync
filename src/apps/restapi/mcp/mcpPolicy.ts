import { mapKeyToVaultPath, type SearchMatch } from "@/apps/restapi/s3/gatewayPolicy";

/**
 * The MCP surface's policy, composed as pure functions: the path whitelists
 * and their effective-permission composition, the known text-extension list
 * which identifies a note, the path-identity normalisation of tool inputs, and
 * the result-shaping rules (substring filtering, cap application, line
 * truncation, modification-time sorting). The MCP tool layer delegates to
 * these functions and holds no policy of its own; the wire adapter holds none.
 *
 * The whitelists fence the MCP surface only: one optional list of readable
 * paths and one optional list of writable paths, each a semi-colon separated
 * list of Vault-relative entries. The write list implicitly grants read, so
 * there is no write-only state. Unset means unrestricted: anyone holding the
 * frontend password already has full Vault access through the S3 surface, so
 * the fences are a deliberate narrowing and not a hidden default.
 */

/** The parsed whitelists and the effective-permission composition over them. */
export interface McpPathPermissions {
    /** True when no whitelist is configured: every path is readable and writable. */
    readonly unrestricted: boolean;
    /** The normalised readable-path entries; empty when unset or empty. */
    readonly readEntries: readonly string[];
    /** The normalised writable-path entries; empty when unset or empty. */
    readonly writeEntries: readonly string[];
}

/**
 * Parse one semi-colon separated whitelist variable into normalised entries.
 * Entries may name a file or a folder and accept leading slashes, which are
 * stripped; trailing slashes are stripped as well, so a folder entry may be
 * written in either form. Empty entries are dropped. Each entry is normalised
 * through the gateway's existing path-identity mapping — never a second case
 * or normalisation regime — so a differently-cased or differently-normalised
 * path cannot slip past a fence; an entry which is not a valid Vault path is
 * dropped, failing closed.
 */
export function parseWhitelistEntries(source: string | undefined): readonly string[] {
    if (source === undefined) return [];
    const entries: string[] = [];
    for (const rawEntry of source.split(";")) {
        const trimmed = rawEntry.trim();
        if (trimmed === "") continue;
        const stripped = trimmed.replace(/^\/+/u, "").replace(/\/+$/u, "");
        if (stripped === "") continue;
        const normalized = mapKeyToVaultPath(stripped);
        if (normalized === null) continue;
        entries.push(normalized);
    }
    return entries;
}

/**
 * Compose the effective permissions from the two whitelist variables. The
 * surface is unrestricted exactly when no entry is configured on either side;
 * otherwise the fences apply, with the write list implicitly granting read.
 */
export function createMcpPathPermissions(readSource: string | undefined, writeSource: string | undefined): McpPathPermissions {
    const readEntries = parseWhitelistEntries(readSource);
    const writeEntries = parseWhitelistEntries(writeSource);
    return {
        unrestricted: readEntries.length === 0 && writeEntries.length === 0,
        readEntries,
        writeEntries,
    };
}

/**
 * Segment-wise prefix matching on path segments: the entry `example` allows
 * every file under the `example` directory and the entry itself, and does not
 * match the near-miss path `example-old`.
 */
function pathMatchesEntry(vaultPath: string, entry: string): boolean {
    if (vaultPath === entry) return true;
    return vaultPath.startsWith(`${entry}/`);
}

/** Whether a Vault path is within the effective read permission. */
export function canReadPath(permissions: McpPathPermissions, vaultPath: string): boolean {
    if (permissions.unrestricted) return true;
    return (
        permissions.readEntries.some((entry) => pathMatchesEntry(vaultPath, entry)) ||
        permissions.writeEntries.some((entry) => pathMatchesEntry(vaultPath, entry))
    );
}

/** Whether a Vault path is within the effective write permission. */
export function canWritePath(permissions: McpPathPermissions, vaultPath: string): boolean {
    if (permissions.unrestricted) return true;
    return permissions.writeEntries.some((entry) => pathMatchesEntry(vaultPath, entry));
}

/**
 * Whether a directory-scoped tool may operate on the named directory. The
 * directory is the operation's scope, so a directory outside the effective
 * read permission is refused with a clear error rather than answering an empty
 * result. The Vault root is always within the permission: it contains every
 * permitted path, and the row-level filtering keeps the results fenced. A
 * directory which contains a permitted entry is within the permission as well.
 */
export function canReadDirectory(permissions: McpPathPermissions, directory: string): boolean {
    if (permissions.unrestricted) return true;
    if (directory === "") return true;
    const entries = [...permissions.readEntries, ...permissions.writeEntries];
    return entries.some((entry) => pathMatchesEntry(directory, entry) || entry.startsWith(`${directory}/`));
}

/**
 * Normalise a file path given by a tool call through the gateway's existing
 * path-identity mapping: leading slashes are stripped and the remainder must
 * be a valid Vault path. Answers undefined for an invalid path.
 */
export function normalizeVaultPathInput(rawPath: string): string | undefined {
    const stripped = rawPath.replace(/^\/+/u, "");
    if (stripped === "") return undefined;
    return mapKeyToVaultPath(stripped) ?? undefined;
}

/**
 * Normalise a directory given by a tool call: the Vault root (`/` or an empty
 * string) answers the empty string, and any other directory is normalised
 * through the gateway's existing path-identity mapping. Answers undefined for
 * an invalid directory.
 */
export function normalizeDirectoryInput(rawDirectory: string): string | undefined {
    const trimmed = rawDirectory.trim();
    if (trimmed === "" || trimmed === "/") return "";
    const stripped = trimmed.replace(/^\/+/u, "").replace(/\/+$/u, "");
    if (stripped === "") return "";
    return mapKeyToVaultPath(stripped) ?? undefined;
}

/**
 * The known text extensions which identify a note. One list, one policy,
 * governing every text-aware behaviour of the surface: the three note content
 * tools, the search, `find_note`, and `recent_notes`. Extension matching is
 * case-insensitive and a file with no extension is not a note. The list is
 * MCP-surface policy and not environment-configurable; extending it is a code
 * change with a test. The gateway never filters by extension.
 */
export const NOTE_TEXT_EXTENSIONS: readonly string[] = [
    "md", "markdown", "mdown", "mdwn",
    "txt", "text", "log",
    "csv", "tsv", "json", "yaml", "yml", "toml", "xml",
    "ini", "cfg", "conf",
    "html", "htm", "css", "scss", "less",
    "js", "mjs", "cjs", "jsx", "ts", "tsx",
    "py", "sh", "bash", "zsh", "sql", "rb", "php", "pl", "lua", "r",
    "dart", "kt", "swift", "java", "c", "h", "cpp", "cc", "hpp", "cs", "go", "rs",
];

/** Whether a Vault path names a note: a text file of the known-extension list. */
export function isNotePath(vaultPath: string): boolean {
    const name = vaultPath.slice(vaultPath.lastIndexOf("/") + 1);
    const dot = name.lastIndexOf(".");
    // A leading-dot name without a further extension (`.gitignore`) is not a note.
    if (dot < 1) return false;
    const extension = name.slice(dot + 1).toLowerCase();
    return NOTE_TEXT_EXTENSIONS.includes(extension);
}

/** Whether a Vault path's case-insensitive form contains the query substring. */
export function pathContainsSubstring(vaultPath: string, query: string): boolean {
    return vaultPath.toLowerCase().includes(query.toLowerCase());
}

/** Whether a Vault path lies under the named directory; the root directory contains every path. */
export function pathUnderDirectory(vaultPath: string, directory: string): boolean {
    if (directory === "") return true;
    return vaultPath.startsWith(`${directory}/`);
}

/** Keep only the paths within the effective read permission. */
export function filterReadablePaths(paths: readonly string[], permissions: McpPathPermissions): string[] {
    return paths.filter((vaultPath) => canReadPath(permissions, vaultPath));
}

/** Keep only the paths which name a note. */
export function filterNotePaths(paths: readonly string[]): string[] {
    return paths.filter((vaultPath) => isNotePath(vaultPath));
}

/** Keep only the rows within the effective read permission. */
export function filterRowsByReadPermission<T extends { readonly path: string }>(rows: readonly T[], permissions: McpPathPermissions): T[] {
    return rows.filter((row) => canReadPath(permissions, row.path));
}

/** Sort two strings lexicographically. */
function compareStrings(left: string, right: string): number {
    return left < right ? -1 : left > right ? 1 : 0;
}

/** Sort Vault paths lexicographically. */
export function sortByPath(paths: readonly string[]): string[] {
    return [...paths].sort(compareStrings);
}

/** Sort rows by their Vault path, lexicographically. */
export function sortByPathKey<T extends { readonly path: string }>(rows: readonly T[]): T[] {
    return [...rows].sort((left, right) => compareStrings(left.path, right.path));
}

/** Sort rows by modification time descending, with the path as the deterministic tie-break. */
export function sortByModifiedTimeDesc<T extends { readonly path: string; readonly mtime: number }>(rows: readonly T[]): T[] {
    return [...rows].sort((left, right) => right.mtime - left.mtime || compareStrings(left.path, right.path));
}

/** Apply a result cap: at most `cap` items, in their existing order. */
export function capItems<T>(items: readonly T[], cap: number): T[] {
    return items.slice(0, Math.max(0, cap));
}

/**
 * Shape the gateway's raw search matches into the tool's answer: notes only,
 * under the named directory, within the effective read permission, and capped
 * per file. The gateway's bound is the total; the per-file cap is applied
 * here, as MCP-surface policy.
 */
export function filterSearchMatches(
    matches: readonly SearchMatch[],
    options: {
        readonly directory: string;
        readonly permissions: McpPathPermissions;
        readonly maxMatchesPerNote: number;
    }
): readonly SearchMatch[] {
    const perNoteCount = new Map<string, number>();
    const shaped: SearchMatch[] = [];
    for (const match of matches) {
        if (!isNotePath(match.path)) continue;
        if (!pathUnderDirectory(match.path, options.directory)) continue;
        if (!canReadPath(options.permissions, match.path)) continue;
        const seen = perNoteCount.get(match.path) ?? 0;
        if (seen >= options.maxMatchesPerNote) continue;
        perNoteCount.set(match.path, seen + 1);
        shaped.push(match);
    }
    return shaped;
}

/** Truncate a long matched line for the search answer. */
export function truncateMatchLine(text: string, maxChars: number): string {
    if (text.length <= maxChars) return text;
    return `${text.slice(0, maxChars)}\u2026`;
}

/** The default result cap of `find_note`. */
export const MCP_FIND_NOTE_DEFAULT_MAX_RESULTS = 50;

/** The default result cap of `recent_notes`. */
export const MCP_RECENT_NOTES_DEFAULT_LIMIT = 25;

/** The default per-file match cap of `search_note_content`. */
export const MCP_SEARCH_DEFAULT_MAX_MATCHES_PER_NOTE = 20;

/** The default total match cap of `search_note_content`, passed to the gateway as its bound. */
export const MCP_SEARCH_DEFAULT_MAX_MATCHES = 200;

/** The matched-line length beyond which a search answer truncates the line. */
export const MCP_SEARCH_LINE_MAX_CHARS = 200;