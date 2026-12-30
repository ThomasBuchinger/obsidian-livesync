/**
 * The kanban board parser: the board format translated from the standalone
 * Python reference server which wrote board files straight into the remote
 * before the restapi existed. The module is pure — no I/O and no gateway
 * knowledge — so every convention is unit-testable without a wire or a
 * remote. The tool layer (mcpTools) feeds it note content and writes the
 * serialised result through the gateway.
 *
 * The board conventions:
 * - A column is a `## ` heading line. Content before the first heading is
 *   invisible to the parser and preserved on write.
 * - An item is a top-level `- [ ]` or `- [x]` line within a column. Nested
 *   or indented checkboxes are not items: they are preserved verbatim and
 *   invisible to the tools.
 * - A complete column contains a `**Complete**` marker line between its
 *   heading and the next heading; items written into a complete column are
 *   checked, and items moved out of one become unchecked.
 * - An archive column is a column named `archive`, case-insensitive; its
 *   items are hidden from listings by default.
 * - An item number is positional, assigned at parse time in column order and
 *   document order within the column. Numbers are ephemeral: every mutation
 *   shifts them, which is why the mutating tools answer with the refreshed
 *   listing.
 *
 * Everything else in the file — frontmatter, separators, `**Complete**`
 * markers, the Obsidian Kanban plug-in's settings footer, blank lines — is
 * preserved verbatim: the parser only ever locates whole item lines, and a
 * mutation only ever rewrites those lines.
 *
 * The checked state of an item is an artifact of the Markdown todo syntax,
 * not a domain state — the Kanban plug-in reads done-ness from the column —
 * so the tools never expose the parsed mark; `moveBoardItems` re-renders
 * every moved item from the target column's state, which is the only place
 * the mark is ever written.
 *
 * One deliberate departure from the reference: it removes batch-moved lines
 * in the reversed `numbers` order, which pops the wrong lines when the batch
 * is not ascending and leaves the file half-modified. Here the removal runs
 * by the moved items' own line indices in descending order, which matches
 * the reference for ascending batches and keeps the file whole for every
 * batch: a board write succeeds completely or fails completely.
 */

/** A parsed column: a `## ` heading line and the item lines beneath it. */
export interface BoardColumn {
    /** The column's name as written after the heading, trimmed. */
    readonly name: string;
    /** The zero-based index of the heading line. */
    readonly lineIndex: number;
    /** Whether a `**Complete**` marker line stands in the column's body. */
    readonly isComplete: boolean;
    /** Whether the column is named `archive`, case-insensitively. */
    readonly isArchive: boolean;
    /** The zero-based indices of the column's item lines, in document order. */
    readonly itemLineIndices: readonly number[];
}

/**
 * A parsed item line: the answer shape plus the source location and the
 * parsed checkbox mark. The mark is an artifact of the Markdown todo syntax
 * and is never exposed by the tools.
 */
export interface BoardItemState {
    /** The positional number, assigned at parse time in column then document order. */
    readonly number: number;
    /** The owning column's name, exactly as written. */
    readonly columnName: string;
    /** The item's text, trimmed of surrounding whitespace. */
    readonly text: string;
    /** Whether the line's checkbox is marked; an artifact, never exposed. */
    readonly checked: boolean;
    /** The zero-based index of the item line. */
    readonly lineIndex: number;
}

/** A parsed board: every line verbatim, plus the located columns and items. */
export interface BoardState {
    /** Every line of the note, verbatim. */
    readonly lines: readonly string[];
    /** The `## ` columns, in document order. */
    readonly columns: readonly BoardColumn[];
    /** The item lines, numbered in column order and document order. */
    readonly items: readonly BoardItemState[];
}

/**
 * A listed item: the tool answer shape — the number, the column name, and
 * the text, nothing else. The `column_name` key is the tool answer contract
 * and stays snake_case; the parsed checkbox mark is deliberately absent.
 */
export interface BoardItem {
    readonly number: number;
    readonly column_name: string;
    readonly text: string;
}

/** The outcome of parsing a note: a board state, or the `not-a-board` refusal. */
export type BoardParseResult =
    | { readonly ok: true; readonly value: BoardState }
    | { readonly ok: false; readonly reason: "not-a-board"; readonly detail: string };

/** The outcome of a board mutation: the mutated state, or the `invalid-arguments` refusal. */
export type BoardMutationResult =
    | { readonly ok: true; readonly value: BoardState }
    | { readonly ok: false; readonly reason: "invalid-arguments"; readonly detail: string };

/** A column heading: `## ` followed by the column's name. */
const COLUMN_PATTERN = /^##\s+(.+?)\s*$/u;

/**
 * An item line: a top-level `- [ ]` or `- [x]` checkbox and its text. The
 * text class spans every character but the line break, so a carriage return
 * from a Windows-edited file is carried and trimmed like the reference does.
 */
const ITEM_PATTERN = /^- \[([ x])\]\s+([\s\S]*)$/u;

/** The `**Complete**` marker line which makes its column complete. */
const COMPLETE_PATTERN = /^\*\*Complete\*\*\s*$/u;

/** The archive column's name, matched case-insensitively. */
const ARCHIVE_COLUMN_NAME = "archive";

/** The mutable column record the parse pass builds; structurally a `BoardColumn`. */
interface MutableBoardColumn {
    name: string;
    lineIndex: number;
    isComplete: boolean;
    isArchive: boolean;
    itemLineIndices: number[];
}

/**
 * Parse a note's text into a board state. Locates the `## ` column headings
 * and the top-level item lines beneath them, marks complete and archive
 * columns, and assigns the positional item numbers in column order and
 * document order. Every line is carried verbatim; the located structure
 * never rewrites content. Items are discovered in the same order the numbers
 * are assigned, so the single pass numbers them as it locates them.
 */
function parseBoardLines(text: string): BoardState {
    const lines = text.split("\n");
    const columns: MutableBoardColumn[] = [];
    const items: BoardItemState[] = [];
    let current: MutableBoardColumn | undefined = undefined;
    for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
        const line = lines[lineIndex];
        const columnMatch = COLUMN_PATTERN.exec(line);
        if (columnMatch !== null) {
            const name = columnMatch[1].trim();
            current = {
                name,
                lineIndex,
                isComplete: false,
                isArchive: name.toLowerCase() === ARCHIVE_COLUMN_NAME,
                itemLineIndices: [],
            };
            columns.push(current);
            continue;
        }
        // Content before the first heading is invisible to the parser.
        if (current === undefined) continue;
        if (COMPLETE_PATTERN.test(line)) {
            current.isComplete = true;
            continue;
        }
        const itemMatch = ITEM_PATTERN.exec(line);
        if (itemMatch === null) continue;
        current.itemLineIndices.push(lineIndex);
        items.push({
            number: items.length + 1,
            columnName: current.name,
            text: itemMatch[2].trim(),
            checked: itemMatch[1] === "x",
            lineIndex,
        });
    }
    return { lines, columns, items };
}

/**
 * Parse a note's text into a board state. A note with zero `## ` column
 * headings is not a board: the parse refuses it with the `not-a-board`
 * reason instead of answering a misleading empty listing or crashing.
 */
export function parseBoard(text: string): BoardParseResult {
    const state = parseBoardLines(text);
    if (state.columns.length === 0) {
        return {
            ok: false,
            reason: "not-a-board",
            detail:
                "The note has no '## ' column headings, so it is not a kanban board. " +
                "A board is a note with at least one '## ' column heading and '- [ ]' or '- [x]' item lines beneath the headings.",
        };
    }
    return { ok: true, value: state };
}

/** Serialise the board state back to note text: the lines joined verbatim. */
export function serializeBoard(state: BoardState): string {
    return state.lines.join("\n");
}

/** Find a column by name, matched case-insensitively after trimming. */
function findColumnByName(columns: readonly BoardColumn[], name: string): BoardColumn | undefined {
    const target = name.trim().toLowerCase();
    return columns.find((column) => column.name.trim().toLowerCase() === target);
}

/**
 * List the board's items for a tool answer, in number order. Archive column
 * items are hidden unless `includeArchive` is set; mutation answers hide
 * them regardless. Each entry carries the number, the column name, and the
 * text — the parsed checkbox mark is an artifact and never exposed.
 */
export function listBoardItems(state: BoardState, includeArchive: boolean): BoardItem[] {
    const items: BoardItem[] = [];
    for (const item of state.items) {
        const column = findColumnByName(state.columns, item.columnName);
        if (column !== undefined && column.isArchive && includeArchive === false) continue;
        items.push({ number: item.number, column_name: item.columnName, text: item.text });
    }
    return items;
}

/** Render an item line: the checkbox mark carries the column's done-ness. */
function itemLine(checked: boolean, text: string): string {
    return `- [${checked ? "x" : " "}] ${text}`;
}

/** The first line after a column's heading and any consecutive `**Complete**` marker lines. */
function columnBodyStart(lines: readonly string[], column: BoardColumn): number {
    let index = column.lineIndex + 1;
    while (index < lines.length && COMPLETE_PATTERN.test(lines[index])) {
        index += 1;
    }
    return index;
}

/**
 * The line index where a new item lands in the column: above the column's
 * first item when prepending, below its last item when appending, and at
 * the column body's start when the column holds no items yet.
 */
function insertionIndex(lines: readonly string[], column: BoardColumn, prepend: boolean): number {
    if (prepend === true && column.itemLineIndices.length > 0) {
        return column.itemLineIndices[0];
    }
    if (column.itemLineIndices.length === 0) {
        return columnBodyStart(lines, column);
    }
    return column.itemLineIndices[column.itemLineIndices.length - 1] + 1;
}

/** The `invalid-arguments` refusal for an unknown column, listing the board's actual columns. */
function unknownColumn(columnName: string, state: BoardState): BoardMutationResult {
    const columns = state.columns.map((column) => column.name).join(", ");
    return {
        ok: false,
        reason: "invalid-arguments",
        detail: `The column '${columnName}' does not exist on the board. The board's columns are: ${columns}.`,
    };
}

/** The batch's duplicated item numbers, sorted ascending. */
function duplicateNumbers(numbers: readonly number[]): number[] {
    const seen = new Set<number>();
    const duplicates = new Set<number>();
    for (const number of numbers) {
        if (seen.has(number)) duplicates.add(number);
        seen.add(number);
    }
    return [...duplicates].sort((left, right) => left - right);
}

/**
 * Add an item to the named column and answer the mutated board. The text is
 * trimmed and must not be empty; the checkbox mark is rendered from the
 * target column's done-ness, so an item written into a complete column is
 * checked. The input state is not modified: the answer carries a fresh state
 * reparsed from the mutated lines, with the item numbers reassigned.
 */
export function addBoardItem(state: BoardState, columnName: string, text: string, prepend: boolean): BoardMutationResult {
    const column = findColumnByName(state.columns, columnName);
    if (column === undefined) return unknownColumn(columnName, state);
    const trimmedText = text.trim();
    if (trimmedText === "") {
        return { ok: false, reason: "invalid-arguments", detail: "The item text must not be empty or whitespace-only." };
    }
    const lines = [...state.lines];
    const insertAt = insertionIndex(lines, column, prepend);
    lines.splice(insertAt, 0, itemLine(column.isComplete, trimmedText));
    return { ok: true, value: parseBoardLines(lines.join("\n")) };
}

/**
 * Move the numbered items to the named column in one mutation and answer the
 * mutated board. The batch must be non-empty and free of duplicates, and
 * every number must exist on the board. The moved items are placed in the
 * order the `numbers` list gives them — the reference's placement — and
 * re-rendered from the target column's done-ness, which is the only place
 * the checkbox mark is ever written. The input state is not modified.
 */
export function moveBoardItems(state: BoardState, numbers: number[], columnName: string, prepend: boolean): BoardMutationResult {
    const targetColumn = findColumnByName(state.columns, columnName);
    if (targetColumn === undefined) return unknownColumn(columnName, state);
    if (numbers.length === 0) {
        return { ok: false, reason: "invalid-arguments", detail: "The 'numbers' batch must not be empty." };
    }
    const duplicates = duplicateNumbers(numbers);
    if (duplicates.length > 0) {
        return {
            ok: false,
            reason: "invalid-arguments",
            detail: `The 'numbers' batch repeats item number(s): ${duplicates.join(", ")}. Each item number may appear at most once in a batch.`,
        };
    }

    // Collect the moved items in the batch's order and the missing numbers
    // in one pass: the batch carries no duplicates, so every listed number
    // maps to at most one item.
    const itemsByNumber = new Map<number, BoardItemState>(state.items.map((item) => [item.number, item]));
    const movedItems: BoardItemState[] = [];
    const missingNumbers: number[] = [];
    for (const number of numbers) {
        const item = itemsByNumber.get(number);
        if (item === undefined) {
            missingNumbers.push(number);
        } else {
            movedItems.push(item);
        }
    }
    if (missingNumbers.length > 0) {
        return {
            ok: false,
            reason: "invalid-arguments",
            detail:
                `The board has no items with the number(s): ${missingNumbers.join(", ")}. ` +
                "Item numbers are ephemeral and shift after every mutation; list the board again to get the current numbers.",
        };
    }

    // Remove the moved items' own lines in descending index order, so every
    // removal leaves the indices below it valid. The reference removes in
    // the reversed batch order instead, which pops the wrong lines when the
    // batch is not ascending and leaves the file half-modified; descending
    // order matches the reference for ascending batches and keeps the file
    // whole for every batch.
    const remainingLines = [...state.lines];
    for (const item of [...movedItems].sort((left, right) => right.lineIndex - left.lineIndex)) {
        remainingLines.splice(item.lineIndex, 1);
    }

    // The reparse reassigns the surviving items' numbers; the moved items'
    // texts travel with `movedItems`. Removing item lines never removes a
    // heading line, so the reparse carries the same columns in the same
    // order: the positional lookup below stands at the target column, with
    // its line indices shifted by the removal.
    const afterRemoval = parseBoardLines(remainingLines.join("\n"));
    const targetAfterRemoval = afterRemoval.columns[state.columns.indexOf(targetColumn)];

    const placedLines = [...afterRemoval.lines];
    let insertAt = insertionIndex(afterRemoval.lines, targetAfterRemoval, prepend);
    for (const item of movedItems) {
        placedLines.splice(insertAt, 0, itemLine(targetAfterRemoval.isComplete, item.text));
        insertAt += 1;
    }
    return { ok: true, value: parseBoardLines(placedLines.join("\n")) };
}
