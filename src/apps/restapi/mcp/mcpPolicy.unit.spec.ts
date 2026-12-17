import { describe, expect, it } from "vitest";
import {
    MCP_FIND_NOTE_DEFAULT_MAX_RESULTS,
    MCP_RECENT_NOTES_DEFAULT_LIMIT,
    MCP_SEARCH_DEFAULT_MAX_MATCHES,
    MCP_SEARCH_DEFAULT_MAX_MATCHES_PER_NOTE,
    MCP_SEARCH_LINE_MAX_CHARS,
    NOTE_TEXT_EXTENSIONS,
    capItems,
    canReadDirectory,
    canReadPath,
    canWritePath,
    createMcpPathPermissions,
    filterNotePaths,
    filterReadablePaths,
    filterRowsByReadPermission,
    filterSearchMatches,
    isNotePath,
    normalizeDirectoryInput,
    normalizeVaultPathInput,
    parseWhitelistEntries,
    pathContainsSubstring,
    pathUnderDirectory,
    sortByModifiedTimeDesc,
    sortByPath,
    sortByPathKey,
    truncateMatchLine,
} from "./mcpPolicy";

describe("parseWhitelistEntries", () => {
    it("answers an empty list when the variable is unset or empty", () => {
        expect(parseWhitelistEntries(undefined)).toEqual([]);
        expect(parseWhitelistEntries("")).toEqual([]);
        expect(parseWhitelistEntries("   ")).toEqual([]);
    });

    it("splits the semi-colon separated list and drops empty entries", () => {
        expect(parseWhitelistEntries("example;other;;note.md;")).toEqual(["example", "other", "note.md"]);
    });

    it("strips leading slashes from entries", () => {
        expect(parseWhitelistEntries("/example;//note.md")).toEqual(["example", "note.md"]);
    });

    it("strips trailing slashes so a folder entry may be written in either form", () => {
        expect(parseWhitelistEntries("example/;other")).toEqual(["example", "other"]);
    });

    it("drops entries which are not valid Vault paths, failing closed", () => {
        // Entries with empty path segments and internal document namespaces
        // are dropped rather than widening or breaking the fence.
        expect(parseWhitelistEntries("example//deep;h:chunk;i:meta;ps:plug-in;good")).toEqual(["good"]);
    });

    it("trims surrounding whitespace of each entry", () => {
        expect(parseWhitelistEntries("  example  ;  other  ")).toEqual(["example", "other"]);
    });
});

describe("createMcpPathPermissions", () => {
    it("is unrestricted exactly when both lists are empty or unset", () => {
        expect(createMcpPathPermissions(undefined, undefined).unrestricted).toBe(true);
        expect(createMcpPathPermissions("", "").unrestricted).toBe(true);
        expect(createMcpPathPermissions("example", undefined).unrestricted).toBe(false);
        expect(createMcpPathPermissions(undefined, "example").unrestricted).toBe(false);
    });

    it("keeps the parsed entries on the composition", () => {
        const permissions = createMcpPathPermissions("example;notes", "/inbox");
        expect(permissions.readEntries).toEqual(["example", "notes"]);
        expect(permissions.writeEntries).toEqual(["inbox"]);
    });

    it("refuses writes when the read list is set and the write list is empty", () => {
        const permissions = createMcpPathPermissions("example", undefined);
        expect(canReadPath(permissions, "example/note.md")).toBe(true);
        expect(canWritePath(permissions, "example/note.md")).toBe(false);
    });
});

describe("canReadPath and canWritePath", () => {
    it("answers every path when the surface is unrestricted", () => {
        const permissions = createMcpPathPermissions(undefined, undefined);
        expect(canReadPath(permissions, "anything/at/all.md")).toBe(true);
        expect(canWritePath(permissions, "anything/at/all.md")).toBe(true);
    });

    it("matches a folder entry over every file beneath it", () => {
        const permissions = createMcpPathPermissions("example", undefined);
        expect(canReadPath(permissions, "example")).toBe(true);
        expect(canReadPath(permissions, "example/note.md")).toBe(true);
        expect(canReadPath(permissions, "example/deep/other.md")).toBe(true);
    });

    it("does not match a segment prefix which stops at the segment boundary", () => {
        // The near-miss case from the specification: `example` must not allow
        // `example-old`.
        const permissions = createMcpPathPermissions("example", undefined);
        expect(canReadPath(permissions, "example-old")).toBe(false);
        expect(canReadPath(permissions, "example-old/note.md")).toBe(false);
        expect(canReadPath(permissions, "examples")).toBe(false);
    });

    it("matches a file entry over its own segment sequence", () => {
        const permissions = createMcpPathPermissions("notes/daily.md", undefined);
        expect(canReadPath(permissions, "notes/daily.md")).toBe(true);
        expect(canReadPath(permissions, "notes/other.md")).toBe(false);
    });

    it("grants read from the write list, so there is no write-only state", () => {
        const permissions = createMcpPathPermissions(undefined, "inbox");
        expect(canReadPath(permissions, "inbox/note.md")).toBe(true);
        expect(canWritePath(permissions, "inbox/note.md")).toBe(true);
        expect(canReadPath(permissions, "elsewhere/note.md")).toBe(false);
    });

    it("unions the two lists for the effective read permission", () => {
        const permissions = createMcpPathPermissions("readable", "writable");
        expect(canReadPath(permissions, "readable/note.md")).toBe(true);
        expect(canReadPath(permissions, "writable/note.md")).toBe(true);
        expect(canWritePath(permissions, "readable/note.md")).toBe(false);
        expect(canWritePath(permissions, "writable/note.md")).toBe(true);
    });
});

describe("canReadDirectory", () => {
    it("answers every directory when the surface is unrestricted", () => {
        const permissions = createMcpPathPermissions(undefined, undefined);
        expect(canReadDirectory(permissions, "")).toBe(true);
        expect(canReadDirectory(permissions, "any/where")).toBe(true);
    });

    it("always allows the Vault root, which contains the permitted paths", () => {
        const permissions = createMcpPathPermissions("example", undefined);
        expect(canReadDirectory(permissions, "")).toBe(true);
    });

    it("refuses a directory outside the effective read permission", () => {
        const permissions = createMcpPathPermissions("example", undefined);
        expect(canReadDirectory(permissions, "secret")).toBe(false);
        expect(canReadDirectory(permissions, "example-old")).toBe(false);
    });

    it("allows an ancestor of a permitted entry and the permitted directory itself", () => {
        const permissions = createMcpPathPermissions("example/deep", "inbox");
        expect(canReadDirectory(permissions, "example")).toBe(true);
        expect(canReadDirectory(permissions, "example/deep")).toBe(true);
        expect(canReadDirectory(permissions, "inbox")).toBe(true);
    });

    it("treats write entries as within the read permission", () => {
        const permissions = createMcpPathPermissions(undefined, "inbox");
        expect(canReadDirectory(permissions, "inbox")).toBe(true);
        // A subdirectory of a permitted directory is within the permission,
        // because everything beneath a permitted entry is readable.
        expect(canReadDirectory(permissions, "inbox/deeper")).toBe(true);
    });
});

describe("path input normalisation", () => {
    it("normalises a file path and answers undefined for an invalid one", () => {
        expect(normalizeVaultPathInput("/example/note.md")).toBe("example/note.md");
        expect(normalizeVaultPathInput("example/note.md")).toBe("example/note.md");
        expect(normalizeVaultPathInput("/")).toBeUndefined();
        expect(normalizeVaultPathInput("")).toBeUndefined();
        expect(normalizeVaultPathInput("example//note.md")).toBeUndefined();
        expect(normalizeVaultPathInput("example/")).toBeUndefined();
        expect(normalizeVaultPathInput("h:chunk")).toBeUndefined();
    });

    it("normalises a directory input, with the root answering the empty string", () => {
        expect(normalizeDirectoryInput("/")).toBe("");
        expect(normalizeDirectoryInput("")).toBe("");
        expect(normalizeDirectoryInput("   ")).toBe("");
        expect(normalizeDirectoryInput("/example/")).toBe("example");
        expect(normalizeDirectoryInput("example")).toBe("example");
        expect(normalizeDirectoryInput("example//deep")).toBeUndefined();
    });
});

describe("note identification", () => {
    it("identifies files of the known text extensions, case-insensitively", () => {
        expect(isNotePath("note.md")).toBe(true);
        expect(isNotePath("note.MD")).toBe(true);
        expect(isNotePath("notes/daily.markdown")).toBe(true);
        expect(isNotePath("data.json")).toBe(true);
        expect(isNotePath("script.PY")).toBe(true);
    });

    it("does not identify files without an extension or with an unknown extension", () => {
        expect(isNotePath("README")).toBe(false);
        expect(isNotePath("image.png")).toBe(false);
        expect(isNotePath("archive.zip")).toBe(false);
        expect(isNotePath(".gitignore")).toBe(false);
    });

    it("treats the extension list as the one policy, with no extensionless note", () => {
        // The list is hardcoded MCP policy; every entry is a plain extension.
        for (const extension of NOTE_TEXT_EXTENSIONS) {
            expect(isNotePath(`file.${extension}`)).toBe(true);
            expect(isNotePath(`file.${extension.toUpperCase()}`)).toBe(true);
        }
    });
});

describe("result shaping", () => {
    it("matches a case-insensitive substring of the path", () => {
        expect(pathContainsSubstring("Notes/Daily.md", "DAILY")).toBe(true);
        expect(pathContainsSubstring("Notes/Daily.md", "daily")).toBe(true);
        expect(pathContainsSubstring("Notes/Daily.md", "missing")).toBe(false);
    });

    it("tests directory containment, with the root containing every path", () => {
        expect(pathUnderDirectory("example/note.md", "example")).toBe(true);
        expect(pathUnderDirectory("example/note.md", "")).toBe(true);
        expect(pathUnderDirectory("example/note.md", "other")).toBe(false);
        expect(pathUnderDirectory("example-old/note.md", "example")).toBe(false);
    });

    it("filters paths by the effective read permission", () => {
        const permissions = createMcpPathPermissions("example", undefined);
        expect(filterReadablePaths(["example/a.md", "secret/b.md", "example/c.md"], permissions)).toEqual(["example/a.md", "example/c.md"]);
    });

    it("filters paths down to notes", () => {
        expect(filterNotePaths(["a.md", "b.png", "c.txt", "README"])).toEqual(["a.md", "c.txt"]);
    });

    it("filters rows by the effective read permission", () => {
        const permissions = createMcpPathPermissions("example", undefined);
        const rows = [{ path: "example/a.md", line: 1, text: "x" }, { path: "secret/b.md", line: 1, text: "y" }];
        expect(filterRowsByReadPermission(rows, permissions)).toEqual([rows[0]]);
    });

    it("sorts paths lexicographically", () => {
        expect(sortByPath(["b.md", "a.md", "c/a.md"])).toEqual(["a.md", "b.md", "c/a.md"]);
    });

    it("sorts rows by their path", () => {
        const rows = [{ path: "b.md", size: 1 }, { path: "a.md", size: 2 }];
        expect(sortByPathKey(rows).map((row) => row.path)).toEqual(["a.md", "b.md"]);
    });

    it("sorts rows by modification time descending, with the path as the tie-break", () => {
        const rows = [
            { path: "b.md", mtime: 10 },
            { path: "a.md", mtime: 20 },
            { path: "c.md", mtime: 10 },
            { path: "d.md", mtime: 5 },
        ];
        expect(sortByModifiedTimeDesc(rows).map((row) => row.path)).toEqual(["a.md", "b.md", "c.md", "d.md"]);
    });

    it("applies a result cap in the existing order", () => {
        expect(capItems([1, 2, 3, 4], 2)).toEqual([1, 2]);
        expect(capItems([1, 2], 5)).toEqual([1, 2]);
    });
});

describe("filterSearchMatches", () => {
    const permissions = createMcpPathPermissions(undefined, undefined);
    const matches = [
        { path: "example/a.md", line: 1, text: "needle" },
        { path: "example/bin.png", line: 1, text: "needle" },
        { path: "secret/b.md", line: 1, text: "needle" },
        { path: "example/a.md", line: 5, text: "needle" },
    ];

    it("keeps notes only, within the directory, and within the permission", () => {
        const shaped = filterSearchMatches(matches, { directory: "example", permissions, maxMatchesPerNote: 20 });
        expect(shaped.map((match) => `${match.path}:${match.line}`)).toEqual(["example/a.md:1", "example/a.md:5"]);
    });

    it("caps the matches per file", () => {
        const shaped = filterSearchMatches(matches, { directory: "", permissions, maxMatchesPerNote: 1 });
        expect(shaped.map((match) => `${match.path}:${match.line}`)).toEqual(["example/a.md:1", "secret/b.md:1"]);
    });

    it("searches the whole Vault when the directory is the root", () => {
        const shaped = filterSearchMatches(matches, { directory: "", permissions, maxMatchesPerNote: 20 });
        expect(shaped.map((match) => match.path)).toEqual(["example/a.md", "secret/b.md", "example/a.md"]);
    });
});

describe("truncateMatchLine", () => {
    it("keeps a short line unchanged", () => {
        expect(truncateMatchLine("short", MCP_SEARCH_LINE_MAX_CHARS)).toBe("short");
    });

    it("truncates a long line and marks the ellipsis", () => {
        const long = "x".repeat(MCP_SEARCH_LINE_MAX_CHARS + 50);
        const truncated = truncateMatchLine(long, MCP_SEARCH_LINE_MAX_CHARS);
        expect(truncated).toHaveLength(MCP_SEARCH_LINE_MAX_CHARS + 1);
        expect(truncated.endsWith("\u2026")).toBe(true);
    });
});

describe("tool defaults", () => {
    it("pins the defaults of the specification", () => {
        expect(MCP_FIND_NOTE_DEFAULT_MAX_RESULTS).toBe(50);
        expect(MCP_SEARCH_DEFAULT_MAX_MATCHES_PER_NOTE).toBe(20);
        expect(MCP_SEARCH_DEFAULT_MAX_MATCHES).toBe(200);
        expect(MCP_RECENT_NOTES_DEFAULT_LIMIT).toBe(25);
    });
});