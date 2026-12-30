# PRD 004: restapi — kanban board tools

This PRD builds on **PRD 003** (restapi — MCP surface): the kanban board tools join the admitted set on the existing MCP surface, compose the same gateway, and inherit its correctness guarantees. The board format translated here comes from a standalone Python MCP server which wrote board files directly into S3 before restapi existed; that server is reference material only and is not modified by this change.

## Problem Statement

I run AI agents against my Vault through the restapi MCP surface, and I keep task boards as Markdown notes in that Vault. My agents manage those boards through a separate Python MCP server which writes the board files straight into S3: a second server, a second credential, and a write path which bypasses every guarantee the Self-hosted LiveSync device provides — no synchronisation before reads, no verified atomic writes, no conflict healing, and no whitelist fencing. The split cannot stay: the agent tools should carry the same correctness guarantees as every other tool on the surface, and the old server's personal board registry — a hardcoded name-to-file map with agent-facing descriptions — does not belong in a general-purpose surface.

## Solution

Three kanban board tools — `kanban_list_items`, `kanban_add_item`, `kanban_move_item` — join the admitted set on the existing MCP surface. A **board** is a Vault note identified by its path: no registry, no buckets, and no new configuration. A new pure parser module translates the board's Markdown conventions (`## ` columns, `- [ ]` / `- [x]` items, `**Complete**` markers, the Archive column) and is the only genuinely new logic; the tool handlers compose the existing gateway operations in the shape `append_note` already established. Reads answer from the remote's current state; mutating tools perform a read-modify-write with the read revision as an internal If-Match, answer with the refreshed item listing, and fail cleanly when a racing change stands. The board file's non-item content is preserved verbatim. Errors add two typed names — `not-a-board` and `invalid-arguments` — to the surface's existing vocabulary.

## User Stories

1. As an agent operator, I want the kanban board tools on the same MCP surface which already serves my Vault tools, so that my agent runtime needs no second server or credential.
2. As an agent operator, I want to list a board's items by its Vault path, so that I can see the board's current state before acting on it.
3. As an agent operator, I want each listed item to carry its number, its column name, and its text, so that I can reference items precisely and know where they stand.
4. As an agent operator, I want Archive items hidden from the listing by default, so that finished history does not crowd the active board.
5. As an agent operator, I want an optional flag to include Archive items, so that I can review archived history when I need it.
6. As an agent operator, I want to add an item to a column I name, so that new tasks land where I direct them.
7. As an agent operator, I want the add tool to default to the board's first column, so that a quick capture needs no column name.
8. As an agent operator, I want to choose whether an added item is prepended or appended, so that I control its position within the column.
9. As an agent operator, I want to move one or more items to another column in a single call, so that reorganising a board costs one write, not one per item.
10. As an agent operator, I want moved items re-rendered to match their target column, so that done-ness stays consistent with column membership.
11. As an agent operator, I want every mutating tool to answer with the refreshed item listing, so that I always act on current numbers without a second call.
12. As an agent operator, I want the tool descriptions to carry the re-list guidance for ephemeral numbers, so that I refresh the numbers before a second mutation.
13. As a vault owner, I want the board tools fenced by the existing read and write whitelists, so that the board surface inherits the surface's permission model without configuration.
14. As a vault owner, I want a write which races a concurrent change to fail cleanly, with the remote's state standing, so that agents never create conflicts for my plug-in devices to resolve.
15. As a vault owner, I want every board write verified upstream before success is reported, so that my boards appear on my other devices.
16. As a vault owner, I want the board file's non-item content preserved verbatim — frontmatter, separators, settings footers, blank lines — so that my formatting and the Obsidian Kanban plug-in's metadata survive agent edits.
17. As a vault owner, I want the tools to touch only whole item lines, so that indented checkboxes and any other content are never rewritten.
18. As a vault owner, I want the tools to refuse a note which is not a board, so that a wrong path never masquerades as an empty board.
19. As a vault owner, I want a board write to succeed completely or fail completely, so that a board file is never left half-modified.
20. As a vault owner, I want the tools to refuse absent files and never create a board, so that a typo in a path never silently bootstraps a note.
21. As a vault owner, I want no new configuration variables, so that the feature adds nothing to misconfigure.
22. As a vault owner, I want the board tools to run inside the device's existing serial queue, so that a board operation cannot interleave with another write within the device.
23. As a maintainer, I want the board semantics composed as a pure parser module, so that every convention is unit-testable without a wire or a remote.
24. As a maintainer, I want the tool handlers to compose the gateway's existing operations rather than duplicate their policy, so that the correctness guarantees have one tested implementation.
25. As a maintainer, I want the tool layer and the wire adapter to hold no new policy, so that changes to semantics never touch wire plumbing.
26. As an agent operator, I want a typed error when a column name matches no column, listing the board's actual columns, so that I can correct a misspelling without guessing.
27. As an agent operator, I want a typed error when item numbers reference items which do not exist, listing the missing numbers, so that I can re-list and retry.

## Implementation Decisions

### Board identification

- A board is identified by a `path` parameter, like every other tool on the surface. There is no board registry, no bucket concept, and no per-board configuration; the surface's existing path normalisation, note-extension check, and whitelist machinery apply unchanged.
- The old server's registry (name → bucket + key + description) is not translated. Its descriptions steered which board an agent should use; that steering is client-side knowledge and lives in the agent's own configuration, not in a general-purpose surface. Hardcoding personal board paths into this public repository was explicitly rejected.

### The board format

The parser translates the old conventions exactly, and everything else in the file is preserved verbatim:

- A **column** is a `## ` heading line. Content before the first heading is invisible to the parser and preserved on write.
- An **item** is a top-level `- [ ]` or `- [x]` line within a column. Nested or indented checkboxes are not items: they are preserved verbatim and invisible to the tools (fail-soft, never corrupt).
- A **complete column** is a column containing a `**Complete**` marker line anywhere between its heading and the next heading. Items written into a complete column are checked; items moved out of one become unchecked.
- An **archive column** is a column named `archive`, case-insensitive. `kanban_list_items` hides archive items unless `archive` is true; mutation answers hide them as well.
- An **item number** is positional, assigned at parse time in column order and document order within the column. Numbers are ephemeral and shift after every mutation; the tool descriptions carry the re-list guidance.

### The checkbox mark is an artifact

- The checked state of an item is an artifact of the Markdown todo syntax, not a domain state: the Kanban plug-in reads done-ness from the column. The tools never expose the parsed mark; the item shape stays `{ number, column_name, text }` as in the old implementation.
- `kanban_move_item` keeps the mark consistent by re-rendering every moved item from the target column's state, which is the only place the mark is ever written.

### The write contract

- Mutating tools perform a read-modify-write: `getObject` for content and revision, parse, mutate, serialize, then `putObject` with the read revision as an internal If-Match — the shape `append_note` already uses. There is no `expectedRevision` parameter: consistency is handled internally, and a racing change fails the write cleanly through the gateway's existing racing-write checks and conflict healing.
- The refreshed item listing in a mutating tool's answer is computed from the modified in-memory state, not re-read from the remote: a successful write already carries the gateway's post-write verification, so the bytes written are upstream, and a re-read would cost another full synchronisation and add nothing.
- All three tools answer `{ path, items }`. No revision is included: with no `expectedRevision` parameter the agent has no use for it.

### Batch move order

- A batch move places the moved items in the order the `numbers` array lists them — faithful to the old implementation. The order is irrelevant behaviour, not a contract to advertise: the tool description deliberately does not call it out.

### Error taxonomy

- `not-a-board`: the parser finds zero `## ` columns in the note. The old implementation answered a misleading empty list or crashed on this case; a clear typed error replaces both.
- `invalid-arguments`: every other failure — an unknown `column_name` (the detail lists the board's actual columns), item numbers which do not exist (the detail lists the missing numbers), duplicate or empty `numbers`, empty or whitespace-only `text`, and malformed arguments.
- The existing names are reused unchanged: `invalid-path`, `permission-denied`, `not-found`, `not-a-note`, and the gateway failure mapping.

### Layout and style

- A new pure module in the restapi workspace's MCP directory, `mcpKanban.ts`, holding the board parser translation: parse, serialize, list, add, move, column lookup, insertion-index logic, and number assignment. No I/O and no gateway knowledge. The `mcp` prefix matches `mcpAdapter`, `mcpTools`, and `mcpPolicy`.
- Mutations answer typed result unions with the reasons limited to the two agreed error names, following the repository's house style (`GatewayResult`, `ArgumentRead`); exceptions stay reserved for truly exceptional situations.
- The three tool definitions and handlers join `mcpTools.ts`, following the `append_note` handler shape: validate arguments → permission checks → note-extension check → `getObject` → parse → mutate → serialize → conditional write → answer. The admitted-set wording changes from eight tools to eleven.
- `mcpPolicy.ts`, `mcpAdapter.ts`, and `gateway.ts` are unchanged. The write payload cap, the serial queue, and the failure taxonomy are inherited as-is.

### Documentation

- PRD 003's scope statements ('Eight tools are admitted', 'Eight tools, and only these') record the original decision; an extension note is added at PRD 003's entry point in the same change, preserving its original text.
- The Python reference sources in the restapi scratch directory are left untouched; the PRD cites them as the translation source.
- An `updates.md` entry follows at implementation time, user-visible outcome first, per the release-note guidance.

## Public Interface

### Kanban board parser module (new, pure)

```typescript
type BoardState
type BoardItem
type BoardParseResult
type BoardMutationResult

function parseBoard(text: string): BoardParseResult
function serializeBoard(state: BoardState): string
function listBoardItems(state: BoardState, includeArchive: boolean): BoardItem[]
function addBoardItem(state: BoardState, columnName: string, text: string, prepend: boolean): BoardMutationResult
function moveBoardItems(state: BoardState, numbers: number[], columnName: string, prepend: boolean): BoardMutationResult
```

- A successful `BoardParseResult` carries the `BoardState`; a failure carries the `not-a-board` reason.
- A `BoardItem` carries the number, the column name, and the text — nothing else.
- A successful `BoardMutationResult` carries the mutated `BoardState`; a failure carries the `invalid-arguments` reason and the detail.

### MCP tools (admitted set extended from eight to eleven)

| Tool | Parameters | Answer |
|---|---|---|
| `kanban_list_items` | `path`, optional `archive` (default false) | `{ path, items }` |
| `kanban_add_item` | `path`, `text`, optional `column_name` (default: the first column), optional `prepend` (default false) | `{ path, items }` |
| `kanban_move_item` | `path`, `numbers` (array of integers), `column_name`, optional `prepend` (default false) | `{ path, items }` |

- Each `items` entry carries `number`, `column_name`, and `text`.
- `archive` filters archive-column items in the listing; mutation answers hide archive items regardless.
- The tool schemas are the binding contract; the parameter names above are fixed.

### Configuration, schema, and gateway

- No new configuration variables, no reserved-path changes, and no gateway or core-port changes. No document schema changes.

## Testing Decisions

- A good test exercises the parser module's public surface — `parseBoard`, `serializeBoard`, `listBoardItems`, `addBoardItem`, `moveBoardItems` — through its signatures, with no real database, no real remote, and no wire.
- The parser module is tested, colocated as a unit specification beside the module. Worth pinning: convention recognition (columns, items, the complete marker, the archive name); item numbering and renumbering after mutation; prepend and append insertion; batch move placement in array order and the target column's re-render of the checkbox mark; verbatim preservation of non-item content, including frontmatter and settings footers; nested checkboxes staying invisible; `not-a-board` detection on a file with zero columns; and the mutation failure details (unknown column listing the actual columns, unknown items listing the missing numbers, duplicate numbers refused).
- Deliberately not tested: the three tool handlers' straight-line wiring, the wire adapter, and the gateway — mirroring PRD 003's decision to leave the MCP tool layer's wiring and the S3 adapter untested, with policy carved into pure functions and tested there.
- Prior art: `mcpPolicy.unit.spec.ts` — vitest, `describe`/`it`, pure functions exercised through their public signatures.
- Gates: the repository's check command (type-check, lint, Svelte) and the unit test command. Operational verification with a real MCP client is manual and is not a committed suite.

## Out of Scope

- Deleting items, editing item text, and any separate complete or check tool: archiving and completing are moves, and item text is fixed once written.
- Creating, renaming, or deleting columns.
- A board registry, default-board configuration, per-board descriptions, or any new configuration variable.
- Exposing the parsed checked state in any answer.
- Gateway changes, new gateway operations, and core-port changes.
- Interpreting the Obsidian Kanban plug-in's settings footer: it is preserved verbatim only.
- Nested checkbox support.
- Changes to or removal of the Python reference sources.
- Vault reflection to any file system, and any change to the common library.
- Multiple boards in one note.

## Further Notes

- Item numbers are ephemeral: they shift after every mutation, which is why each mutating tool answers with the refreshed listing and the descriptions carry the re-list guidance. This concerns numbers, not the (undocumented, irrelevant) batch placement order.
- The throughput trade-off is inherited from PRD 002 and PRD 003: every operation pays one synchronisation before it, and writes pay a verified synchronisation after. Board files are small, so the cost is negligible against the guarantee.
- Board operations run in the gateway's existing serial queue, so a board write serialises against all other gateway operations within the device.
- The old server's board descriptions ('Use this board unless specified differently…') were prompt engineering for its own agent runtime. Agents connecting to this surface bring their own steering; the surface stays general-purpose.
- The translation is behaviour-faithful by decision: where the old implementation crashed or answered misleadingly (a file with no columns; empty `text`; an empty `numbers` batch), this change substitutes the agreed typed errors, and every other observable behaviour carries over unchanged.