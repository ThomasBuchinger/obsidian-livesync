import { describe, expect, it } from "vitest";
import type { BoardState } from "./mcpKanban";
import { addBoardItem, listBoardItems, moveBoardItems, parseBoard, serializeBoard } from "./mcpKanban";

/**
 * The fixture board: frontmatter, a nested checkbox inside the first column,
 * a complete column with its `**Complete**` marker, an archive column, and
 * the Obsidian Kanban plug-in's settings footer. Everything but the whole
 * item lines is non-item content which must survive every mutation verbatim.
 */
const BOARD_TEXT = [
    "---",
    "kanban-plugin: board",
    "---",
    "",
    "## To Do",
    "",
    "- [ ] first task",
    "  - [ ] nested subtask",
    "- [x] second task",
    "",
    "## Doing",
    "",
    "- [ ] in progress",
    "",
    "## Done",
    "**Complete**",
    "",
    "- [x] finished work",
    "",
    "## Archive",
    "",
    "- [x] archived work",
    "",
    "%% kanban:settings",
    '{"kanban-plugin":"basic"}',
    "%%",
].join("\n");

/** Parse a fixture text, failing the test when it does not parse as a board. */
function parseFixture(text: string): BoardState {
    const parsed = parseBoard(text);
    if (!parsed.ok) throw new Error(`The fixture did not parse as a board: ${parsed.detail}`);
    return parsed.value;
}

/** The fixture board's parsed state. */
function parseFixtureBoard(): BoardState {
    return parseFixture(BOARD_TEXT);
}

describe("parseBoard", () => {
    it("recognises the columns, the complete marker, and the archive name", () => {
        const parsed = parseBoard(BOARD_TEXT);
        expect(parsed.ok).toBe(true);
        if (!parsed.ok) return;
        expect(parsed.value.columns.map((column) => column.name)).toEqual(["To Do", "Doing", "Done", "Archive"]);
        expect(parsed.value.columns.map((column) => column.isComplete)).toEqual([false, false, true, false]);
        expect(parsed.value.columns.map((column) => column.isArchive)).toEqual([false, false, false, true]);
    });

    it("assigns positional item numbers in column order and document order", () => {
        const state = parseFixtureBoard();
        expect(state.items.map((item) => item.number)).toEqual([1, 2, 3, 4, 5]);
        expect(state.items.map((item) => `${item.columnName}:${item.text}`)).toEqual([
            "To Do:first task",
            "To Do:second task",
            "Doing:in progress",
            "Done:finished work",
            "Archive:archived work",
        ]);
    });

    it("keeps nested and indented checkboxes invisible and verbatim", () => {
        const state = parseFixtureBoard();
        // The nested subtask is not an item: it is not numbered, and its line
        // survives verbatim in the carried lines.
        expect(state.items).toHaveLength(5);
        expect(state.items.some((item) => item.text === "nested subtask")).toBe(false);
        expect(state.lines).toContain("  - [ ] nested subtask");
    });

    it("keeps content before the first heading invisible to the parser", () => {
        const state = parseFixture("preamble text\n- [ ] not an item\n\n## Inbox\n\n- [ ] a real item\n");
        expect(state.columns.map((column) => column.name)).toEqual(["Inbox"]);
        expect(state.items.map((item) => item.text)).toEqual(["a real item"]);
        expect(state.lines[0]).toBe("preamble text");
    });

    it("treats only a '## ' heading as a column", () => {
        // A third-level heading and a heading without the separating space
        // are not columns, so a note carrying neither is not a board.
        const parsed = parseBoard("### Not a column\n##NoSpace\n- [ ] an item\n");
        expect(parsed.ok).toBe(false);
        if (parsed.ok) return;
        expect(parsed.reason).toBe("not-a-board");
    });

    it("refuses a note with zero columns as not-a-board", () => {
        const empty = parseBoard("");
        expect(empty.ok).toBe(false);
        if (empty.ok) return;
        expect(empty.reason).toBe("not-a-board");
        expect(empty.detail).toContain("not a kanban board");

        const itemsWithoutColumns = parseBoard("Some text\n\n- [ ] an item\n- [x] another\n");
        expect(itemsWithoutColumns.ok).toBe(false);
        if (itemsWithoutColumns.ok) return;
        expect(itemsWithoutColumns.reason).toBe("not-a-board");
    });

    it("trims the item text and reads the checkbox mark", () => {
        const state = parseFixtureBoard();
        const first = state.items[0];
        expect(first.text).toBe("first task");
        expect(first.checked).toBe(false);
        expect(state.items[1].checked).toBe(true);

        const spaced = parseFixture("## Inbox\n\n- [ ]   spaced text   \n");
        expect(spaced.items[0].text).toBe("spaced text");
    });

    it("carries a multi-line item's <br> content in the item text", () => {
        // A multi-line item is one physical line whose line breaks are stored
        // as <br> tags: the whole line is the item, breaks and nested-list
        // segments and all.
        const board = parseFixture(
            [
                "## To Do",
                "",
                "- [ ] test item 1<br><br>multiline test<br><br>* nested list 1<br>* nested list 2",
                "- [ ] plain item",
            ].join("\n"),
        );
        expect(board.items).toHaveLength(2);
        expect(board.items[0].text).toBe("test item 1<br><br>multiline test<br><br>* nested list 1<br>* nested list 2");
        expect(board.items[1].text).toBe("plain item");
    });
});

describe("serializeBoard", () => {
    it("round-trips a parsed board verbatim", () => {
        expect(serializeBoard(parseFixtureBoard())).toBe(BOARD_TEXT);
    });
});

describe("listBoardItems", () => {
    it("answers the number, the column name, and the text — nothing else", () => {
        const items = listBoardItems(parseFixtureBoard(), false);
        expect(items).toEqual([
            { number: 1, column_name: "To Do", text: "first task" },
            { number: 2, column_name: "To Do", text: "second task" },
            { number: 3, column_name: "Doing", text: "in progress" },
            { number: 4, column_name: "Done", text: "finished work" },
        ]);
    });

    it("hides archive items by default and includes them on request", () => {
        const state = parseFixtureBoard();
        expect(listBoardItems(state, false)).toHaveLength(4);
        expect(listBoardItems(state, true)).toHaveLength(5);
        expect(listBoardItems(state, true)[4]).toEqual({ number: 5, column_name: "Archive", text: "archived work" });
    });
});

describe("addBoardItem", () => {
    it("appends to the named column and renumbers the items", () => {
        const mutated = addBoardItem(parseFixtureBoard(), "To Do", "new task", false);
        expect(mutated.ok).toBe(true);
        if (!mutated.ok) return;
        expect(listBoardItems(mutated.value, false)).toEqual([
            { number: 1, column_name: "To Do", text: "first task" },
            { number: 2, column_name: "To Do", text: "second task" },
            { number: 3, column_name: "To Do", text: "new task" },
            { number: 4, column_name: "Doing", text: "in progress" },
            { number: 5, column_name: "Done", text: "finished work" },
        ]);
        expect(serializeBoard(mutated.value)).toContain("- [x] second task\n- [ ] new task\n");
    });

    it("prepends above the column's first item", () => {
        const mutated = addBoardItem(parseFixtureBoard(), "To Do", "quick capture", true);
        expect(mutated.ok).toBe(true);
        if (!mutated.ok) return;
        expect(listBoardItems(mutated.value, false)).toEqual([
            { number: 1, column_name: "To Do", text: "quick capture" },
            { number: 2, column_name: "To Do", text: "first task" },
            { number: 3, column_name: "To Do", text: "second task" },
            { number: 4, column_name: "Doing", text: "in progress" },
            { number: 5, column_name: "Done", text: "finished work" },
        ]);
        expect(serializeBoard(mutated.value)).toContain("- [ ] quick capture\n- [ ] first task\n  - [ ] nested subtask\n");
    });

    it("matches the column name case-insensitively", () => {
        const mutated = addBoardItem(parseFixtureBoard(), "to do", "case test", false);
        expect(mutated.ok).toBe(true);
        if (!mutated.ok) return;
        expect(listBoardItems(mutated.value, false)[2]).toEqual({ number: 3, column_name: "To Do", text: "case test" });
    });

    it("renders the checkbox mark from the target column's done-ness", () => {
        // A complete column checks the written item.
        const checked = addBoardItem(parseFixtureBoard(), "Done", "shipped feature", false);
        expect(checked.ok).toBe(true);
        if (!checked.ok) return;
        expect(serializeBoard(checked.value)).toContain("- [x] shipped feature");
        expect(listBoardItems(checked.value, false)[4]).toEqual({ number: 5, column_name: "Done", text: "shipped feature" });

        // An ordinary column writes it unchecked.
        const unchecked = addBoardItem(parseFixtureBoard(), "To Do", "plain task", false);
        expect(unchecked.ok).toBe(true);
        if (!unchecked.ok) return;
        expect(serializeBoard(unchecked.value)).toContain("- [ ] plain task");
    });

    it("inserts into an empty column at the body start, past any complete marker", () => {
        const withMarker = addBoardItem(parseFixture("## Done\n**Complete**"), "Done", "first done", false);
        expect(withMarker.ok).toBe(true);
        if (!withMarker.ok) return;
        expect(serializeBoard(withMarker.value)).toBe("## Done\n**Complete**\n- [x] first done");

        const plain = addBoardItem(parseFixture("## Inbox\n## Done\n**Complete**"), "Inbox", "a task", false);
        expect(plain.ok).toBe(true);
        if (!plain.ok) return;
        expect(serializeBoard(plain.value)).toBe("## Inbox\n- [ ] a task\n## Done\n**Complete**");
    });

    it("places an added item above the settings footer in the last column", () => {
        const mutated = addBoardItem(parseFixtureBoard(), "Archive", "closed", false);
        expect(mutated.ok).toBe(true);
        if (!mutated.ok) return;
        expect(serializeBoard(mutated.value)).toContain("- [x] archived work\n- [ ] closed\n\n%% kanban:settings\n");
    });

    it("refuses an unknown column, listing the board's actual columns", () => {
        const mutated = addBoardItem(parseFixtureBoard(), "Nope", "orphan", false);
        expect(mutated.ok).toBe(false);
        if (mutated.ok) return;
        expect(mutated.reason).toBe("invalid-arguments");
        expect(mutated.detail).toContain("Nope");
        expect(mutated.detail).toContain("To Do");
        expect(mutated.detail).toContain("Doing");
        expect(mutated.detail).toContain("Done");
        expect(mutated.detail).toContain("Archive");
    });

    it("refuses empty and whitespace-only text", () => {
        const empty = addBoardItem(parseFixtureBoard(), "To Do", "", false);
        expect(empty.ok).toBe(false);
        if (empty.ok) return;
        expect(empty.reason).toBe("invalid-arguments");

        const whitespace = addBoardItem(parseFixtureBoard(), "To Do", "   ", false);
        expect(whitespace.ok).toBe(false);
        if (whitespace.ok) return;
        expect(whitespace.reason).toBe("invalid-arguments");
    });

    it("does not modify the input state", () => {
        const state = parseFixtureBoard();
        const mutated = addBoardItem(state, "To Do", "new task", false);
        expect(mutated.ok).toBe(true);
        expect(serializeBoard(state)).toBe(BOARD_TEXT);
        expect(state.items).toHaveLength(5);
    });
});

describe("moveBoardItems", () => {
    it("moves an item to another column and re-renders the mark", () => {
        // Item 1 moves from the unchecked 'To Do' into the complete column:
        // the moved line is re-rendered checked, and no unchecked copy stands.
        const mutated = moveBoardItems(parseFixtureBoard(), [1], "Done", false);
        expect(mutated.ok).toBe(true);
        if (!mutated.ok) return;
        expect(serializeBoard(mutated.value)).toContain("- [x] first task");
        expect(serializeBoard(mutated.value)).not.toContain("- [ ] first task");
        expect(listBoardItems(mutated.value, false)).toEqual([
            { number: 1, column_name: "To Do", text: "second task" },
            { number: 2, column_name: "Doing", text: "in progress" },
            { number: 3, column_name: "Done", text: "finished work" },
            { number: 4, column_name: "Done", text: "first task" },
        ]);
    });

    it("moves a multi-line item whole: every <br> segment travels with it", () => {
        // The multi-line item is a single physical line, so the move lifts the
        // whole line into the target column: no <br> segment is left behind in
        // the source column, and the mark is re-rendered from the target.
        const board = parseFixture(
            [
                "## To Do",
                "",
                "- [ ] plain item",
                "- [ ] test item 1<br><br>multiline test<br><br>* nested list 1<br>* nested list 2",
                "",
                "## Done",
                "**Complete**",
                "",
                "- [x] finished work",
            ].join("\n"),
        );
        const mutated = moveBoardItems(board, [2], "Done", false);
        expect(mutated.ok).toBe(true);
        if (!mutated.ok) return;
        expect(serializeBoard(mutated.value)).toContain(
            "- [x] test item 1<br><br>multiline test<br><br>* nested list 1<br>* nested list 2",
        );
        expect(listBoardItems(mutated.value, false)).toEqual([
            { number: 1, column_name: "To Do", text: "plain item" },
            { number: 2, column_name: "Done", text: "finished work" },
            {
                number: 3,
                column_name: "Done",
                text: "test item 1<br><br>multiline test<br><br>* nested list 1<br>* nested list 2",
            },
        ]);
    });

    it("moves an item out of a complete column unchecked", () => {
        const mutated = moveBoardItems(parseFixtureBoard(), [4], "To Do", false);
        expect(mutated.ok).toBe(true);
        if (!mutated.ok) return;
        expect(serializeBoard(mutated.value)).toContain("- [ ] finished work");
        expect(serializeBoard(mutated.value)).not.toContain("- [x] finished work");
        expect(listBoardItems(mutated.value, false)).toEqual([
            { number: 1, column_name: "To Do", text: "first task" },
            { number: 2, column_name: "To Do", text: "second task" },
            { number: 3, column_name: "To Do", text: "finished work" },
            { number: 4, column_name: "Doing", text: "in progress" },
        ]);
    });

    it("places a batch in the order the numbers list gives them", () => {
        // The batch [2, 1] places 'second task' above 'first task' — the
        // numbers order, not the document order.
        const mutated = moveBoardItems(parseFixtureBoard(), [2, 1], "Done", false);
        expect(mutated.ok).toBe(true);
        if (!mutated.ok) return;
        // Both items leave 'To Do'; 'second task' stands above 'first task',
        // the numbers order, below the column's existing item.
        expect(listBoardItems(mutated.value, false)).toEqual([
            { number: 1, column_name: "Doing", text: "in progress" },
            { number: 2, column_name: "Done", text: "finished work" },
            { number: 3, column_name: "Done", text: "second task" },
            { number: 4, column_name: "Done", text: "first task" },
        ]);
    });

    it("keeps a non-ascending batch whole: no item is lost and no other line is touched", () => {
        // The reference removes in the reversed batch order, which pops the
        // wrong lines for a descending batch; here every moved item's own
        // line is removed and the rest of the file stands.
        const state = parseFixtureBoard();
        const mutated = moveBoardItems(state, [2, 1], "Done", false);
        expect(mutated.ok).toBe(true);
        if (!mutated.ok) return;
        const text = serializeBoard(mutated.value);
        // Both moved items stand, and nothing else was removed or rewritten.
        expect(listBoardItems(mutated.value, true)).toHaveLength(5);
        expect(text).toContain("  - [ ] nested subtask");
        expect(text).toContain("- [x] archived work");
        expect(text).toContain("%% kanban:settings");
        expect(text).toContain("---\nkanban-plugin: board\n---");
    });

    it("places a prepended batch above the target column's items, in batch order", () => {
        const mutated = moveBoardItems(parseFixtureBoard(), [4, 3], "To Do", true);
        expect(mutated.ok).toBe(true);
        if (!mutated.ok) return;
        expect(listBoardItems(mutated.value, false)).toEqual([
            { number: 1, column_name: "To Do", text: "finished work" },
            { number: 2, column_name: "To Do", text: "in progress" },
            { number: 3, column_name: "To Do", text: "first task" },
            { number: 4, column_name: "To Do", text: "second task" },
        ]);
    });

    it("refuses an unknown column, listing the board's actual columns", () => {
        const mutated = moveBoardItems(parseFixtureBoard(), [1], "Nope", false);
        expect(mutated.ok).toBe(false);
        if (mutated.ok) return;
        expect(mutated.reason).toBe("invalid-arguments");
        expect(mutated.detail).toContain("Nope");
        expect(mutated.detail).toContain("To Do");
        expect(mutated.detail).toContain("Archive");
    });

    it("refuses numbers which do not exist, listing the missing numbers", () => {
        const mutated = moveBoardItems(parseFixtureBoard(), [1, 99, 7], "Done", false);
        expect(mutated.ok).toBe(false);
        if (mutated.ok) return;
        expect(mutated.reason).toBe("invalid-arguments");
        // The detail lists the missing numbers only, in the batch's order.
        expect(mutated.detail).toContain("99, 7");
    });

    it("refuses duplicate numbers", () => {
        const mutated = moveBoardItems(parseFixtureBoard(), [1, 1], "Done", false);
        expect(mutated.ok).toBe(false);
        if (mutated.ok) return;
        expect(mutated.reason).toBe("invalid-arguments");
        expect(mutated.detail).toContain("repeats item number(s): 1");
    });

    it("refuses an empty batch", () => {
        const mutated = moveBoardItems(parseFixtureBoard(), [], "Done", false);
        expect(mutated.ok).toBe(false);
        if (mutated.ok) return;
        expect(mutated.reason).toBe("invalid-arguments");
    });

    it("does not modify the input state", () => {
        const state = parseFixtureBoard();
        const mutated = moveBoardItems(state, [1], "Done", false);
        expect(mutated.ok).toBe(true);
        expect(serializeBoard(state)).toBe(BOARD_TEXT);
        expect(state.items).toHaveLength(5);
    });
});
