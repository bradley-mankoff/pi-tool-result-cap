/**
 * tool-result-cap: one limit on every tool result, of 48,000 bytes.
 *
 * A text result of 48,000 bytes or less reaches the agent whole, from every tool and
 * however the call was joined: the package never guesses whether a command opened a
 * file or a diff. A longer result is stored whole in a file in the operating system's
 * scratch area (`os.tmpdir()`), one folder per session, and the agent receives a notice
 * of at most 16,384 bytes instead: its first lines, its last lines (so a failed result
 * keeps the error text at its ending visible), and between them a list of at most
 * 4,096 bytes naming what the hidden part holds — headings, the file names of a diff
 * and labels printed between commands — with line numbers. Text holding no such line
 * says how many lines are hidden. The notice names its file as holding everything only
 * when it does.
 *
 * Where pi itself cut a result before this package saw it (a bash command's output over
 * pi's own limit, say), the whole text is recovered from the full output pi saved — in
 * the result's details, or, when the command timed out or was aborted and pi threw
 * instead of returning details, from the path pi's own message names — and stored or
 * shown from there, with the command's exit status kept in the notice. Where the whole
 * could not be recovered, the part this package saw is stored and the notice says what
 * is missing. Where nothing could be stored, the result passes on as it came: nothing
 * is ever blocked. A shown line cut in the middle is marked with an ellipsis, and the
 * hidden range and the line to read on from start at that cut line.
 *
 * A file opened with pi's read tool gets the same notice, but naming the file itself,
 * which holds the whole file. Reading on from a line (an explicit offset) gives a whole
 * page of the file up to the limit, with the line to go on from, so the pages put
 * together equal the file.
 *
 * Scratch space is outside the working tree and outside the session transcript, so no
 * changed-files check can read a stored result as work, and keeping the files for the
 * life of the session costs nothing to remove: the operating system clears its own
 * scratch area. Non-text content (an image, say) is passed through untouched beside the
 * notice. Replacing the text also drops any structured content the result carried,
 * because pi drops it for a handler that replaces content without returning it again,
 * and the stored text it described no longer matches the notice.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** The one limit on every tool result, in bytes: a result this size or less reaches
 * the agent whole. */
const LIMIT = 48_000;

/** The most bytes a notice for an over-limit result may take the agent. */
const NOTICE_MAX = 16_384;

/** The most bytes the list of hidden landmarks inside a notice may take. */
const LIST_MAX = 4096;

/** The byte size of a piece of text as it would be stored or sent, in UTF-8. */
function byteLength(text: string): number {
	return Buffer.byteLength(text, "utf8");
}

/** How many lines a piece of text holds: newline-terminated lines plus a final
 * unterminated line when there is one, and none for empty text. */
function lineCount(text: string): number {
	if (text === "") {return 0;}

	let lines = 0;
	let newlineAt = text.indexOf("\n");

	while (newlineAt >= 0) {
		lines += 1;
		newlineAt = text.indexOf("\n", newlineAt + 1);
	}

	return text.endsWith("\n") ? lines : lines + 1;
}

/** The lines of a text for showing and counting: split at newlines, with the empty
 * piece after a final newline dropped, so the last line is the last line of text. */
function displayLines(text: string): Array<string> {
	if (text === "") {return [];}

	const lines = text.split("\n");

	if (text.endsWith("\n")) {lines.pop();}

	return lines;
}

/** A name safe to use as one path part: anything but a letter, a digit or ._- becomes -. */
function safeName(value: string): string {
	const cleaned = value.replaceAll(/[^A-Za-z0-9._-]/g, "-");

	return cleaned === "" ? "session" : cleaned;
}

/** One edge of a text within a byte budget, cut at a character boundary so the
 * notice never carries half a character: the beginning when `fromStart`, else the ending. */
function bytesWithin(text: string, maxBytes: number, fromStart: boolean): string {
	if (maxBytes <= 0) {return "";}

	let slice = Buffer.from(text, "utf8");

	if (slice.length <= maxBytes) {return text;}

	slice = fromStart ? slice.subarray(0, maxBytes) : slice.subarray(slice.length - maxBytes);

	while (slice.length > 0) {
		try {
			return new TextDecoder("utf-8", { fatal: true }).decode(slice);
		} catch {
			slice = fromStart ? slice.subarray(0, slice.length - 1) : slice.subarray(1);
		}
	}

	return "";
}

/** What one edge of a text was picked within a byte budget: the picked text, and how
 * many of the text's lines it took, and whether its last line was cut in the middle
 * (marked with an ellipsis at the cut). */
type Pick = { text: string; taken: number; clipped: boolean };

/** Whole lines from one edge of a text within a byte budget, first lines when
 * `fromStart` and last lines otherwise, with how many of the text's lines were taken.
 * A line too long for the budget that is left is clipped to that remainder from the same
 * edge (its beginning at the head, its ending at the tail) instead of ending the pick
 * there, so a short or empty line at the edge never satisfies the pick while the rest
 * of the budget goes to waste, and the clipped line counts as taken. */
function pickLines(text: string, maxBytes: number, fromStart: boolean): Pick {
	if (maxBytes <= 0) {return { text: "", taken: 0, clipped: false };}

	const lines = displayLines(text);
	const picked: Array<string> = [];
	let used = 0;
	let taken = 0;
	let clipped = false;

	for (let offset = 0; offset < lines.length; offset++) {
		const line = lines[fromStart ? offset : lines.length - 1 - offset] ?? "";
		const separator = picked.length > 0 ? 1 : 0;
		const cost = byteLength(line) + separator;

		if (used + cost > maxBytes) {
			// Reserve the mark's bytes so the pick with its mark stays in budget.
			const remainder = maxBytes - used - separator - byteLength("…");

			if (remainder > 0) {
				const cutLine = bytesWithin(line, remainder, fromStart);

				if (cutLine !== "") {
					if (fromStart) {
						picked.push(`${cutLine}…`);
					} else {
						picked.unshift(`…${cutLine}`);
					}

					taken += 1;
					clipped = true;
				}
			}

			break;
		}

		if (fromStart) {
			picked.push(line);
		} else {
			picked.unshift(line);
		}

		used += cost;
		taken += 1;
	}

	return { text: picked.join("\n"), taken, clipped };
}

/** A guard that checks a value is an object with readable fields before the handler reads
 * them. */
function isObject(value: unknown): value is object {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A guard that checks a parsed field before the handler reads it as text. */
function isString(value: unknown): value is string {
	return typeof value === "string";
}

/** A guard that checks a parsed field before the handler reads it as a finite number. */
function isNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

/** What pi itself did to a result before this package saw it, read at the handler from
 * the result's details: the file holding the full output when pi saved one, why it
 * could not when it could not, and the truncation totals when pi truncated. */
type PiCut = {
	fullOutputPath?: string;
	fullOutputError?: string;
	truncated: boolean;
	totalLines?: number;
	totalBytes?: number;
	outputLines?: number;
};

/** What a notice says is missing when the whole result could not be stored. */
function missingNoteOf(cut: PiCut): string {
	if (cut.fullOutputError !== undefined) {
		return `Pi could not save the full output (${cut.fullOutputError}), so the part pi cut away is missing from the stored file.`;
	}

	if (cut.outputLines !== undefined && cut.totalLines !== undefined) {
		return `Pi cut this result before the package saw it: only ${cut.outputLines} of its ${cut.totalLines} lines are in the stored file, and the rest is missing.`;
	}

	return "Pi cut this result before the package saw it, and the part pi cut is missing from the stored file.";
}

/** What pi's own showing of a result ends with, for the cases where pi returned no
 * details: a command that timed out or was aborted makes pi throw, so the result
 * carries the text pi built — its showing notice naming the saved full output (or why
 * it could not be saved) and its status line — and none of its details. */
type PiSuffix = {
	fullOutputPath?: string;
	fullOutputError?: string;
	totalLines?: number;
	statusLine: string;
};

/** Reads pi's own showing notice and status line off the end of a result's text. The
 * showing notice is trusted only from a bash result that is an error ending in pi's
 * timeout or abort status line, and only as the last bracketed message standing
 * directly before that line, on a line of its own, with numbers that match the
 * showing before it, naming a saved-output file pi itself mints in the temp
 * folder: where pi cut a result it showed the last of its own 50KB and
 * 2,000 lines, and its notice says lines start-end of the whole, ending at the
 * whole, or the end of one line filling that showing. An ordinary result that
 * merely quotes such a message (an agent reading logs, session files or this
 * package's own code), even one that then times out, is not pi's notice and must
 * not be read as one: pi adds no notice of its own to a result it did not cut, so
 * a quoted notice there must also match that showing and name a file pi mints,
 * or it is not read as one. */
function piSuffixOf(text: string, toolName: string, isError: boolean): PiSuffix {
	const suffix: PiSuffix = { statusLine: "" };
	const status = /(Command exited with code \d+|Command timed out after [^\n]+|Command aborted|Command terminated without an exit code)\s*$/.exec(text);

	if (status) {suffix.statusLine = (status[1] ?? "").trim();}

	const statusText = status?.[1] ?? "";

	if (toolName !== "bash" || !isError || !(statusText.startsWith("Command timed out") || statusText === "Command aborted")) {
		return suffix;
	}

	const beforeStatus = text.slice(0, status?.index ?? text.length).trimEnd();
	const showing = /\[Showing (?:lines (\d+)-(\d+) of (\d+)|last [^\]]*? of line (\d+))(?: [^\]]*)?\. (?:Full output: ([^\]]+)|Could not save the full output: ([^\]]+))\]$/.exec(beforeStatus);

	if (!showing) {return suffix;}

	// Pi joins the showing to the text it shows with a blank line and puts this notice
	// on a line of its own: a bracket quoted inside a line of the command's own output
	// is never pi's notice.
	if (showing.index > 0 && beforeStatus[showing.index - 1] !== "\n") {return suffix;}

	const shownBeforeNotice = beforeStatus.slice(0, showing.index);
	const shown = shownBeforeNotice.endsWith("\n\n") ? shownBeforeNotice.slice(0, -2) : shownBeforeNotice;
	const shownBytes = byteLength(shown);

	if (showing[1] !== undefined) {
		const start = Number(showing[1]);
		const end = Number(showing[2]);
		const total = Number(showing[3]);

		// The showing before the notice holds exactly the lines it names, allowing one
		// for the showing's final newline, which counting cannot tell from a blank
		// last line shown.
		const shownPieces = shown === "" ? 0 : shown.split("\n").length;
		const namedLines = end - start + 1;

		if (end !== total || start < 2 || (namedLines !== shownPieces && namedLines !== shownPieces - 1) || shownBytes > 51_200) {return suffix;}
	} else if (showing[4] !== undefined) {
		// The end of one long line fills pi's own 50KB showing, with any blank lines
		// after that line: a short quoted notice fills nothing.
		if (shownBytes < 50_000 || shownBytes > 51_200) {return suffix;}
	} else {
		return suffix;
	}

	// A path read out of result text is the command's own words until it is shaped
	// like the saved-output file pi mints: a `pi-bash-` file with sixteen hex digits
	// directly in the temp folder. A quoted notice naming any other file names a
	// file pi never wrote for this result.
	if (showing[5] !== undefined) {
		const namedPath = showing[5].trim();

		if (resolve(dirname(namedPath)) !== resolve(tmpdir()) || !/^pi-bash-[0-9a-f]{16}\.log$/.test(basename(namedPath))) {return suffix;}

		suffix.fullOutputPath = namedPath;
	}

	if (showing[3] !== undefined) {suffix.totalLines = Number(showing[3]);}

	if (showing[6] !== undefined) {suffix.fullOutputError = showing[6].trim();}

	return suffix;
}

/** One landmark in the hidden part of a result: the text to list, what kind of
 * landmark it is, and for a diff file name, the name itself so the same file listed
 * twice in a few lines lists once. */
type Landmark = { text: string; diffName?: string; kind: "diff" | "label" | "heading" };

/** Shortens a landmark's text for the list, so one long heading cannot take the list's
 * whole budget. */
function shortLine(text: string): string {
	return text.length > 120 ? `${text.slice(0, 117)}...` : text;
}

/** The landmark a line holds, if it holds one: a Markdown heading, a diff's file name
 * (from its `diff --git` line, or its `+++ b/` / `--- a/` lines in a plain diff), or a
 * label printed between commands (a line starting with a run of `=`, `-`, `*`, `~` or
 * `_`, or a short line in capitals alone). Anything else holds no landmark. */
function landmarkOf(line: string): Landmark | undefined {
	const trimmed = line.trim();

	// A heading stands at the start of its line: an indented `#` is a comment in the
	// code around it, not a heading of the text.
	const heading = /^#{1,6}\s+/.exec(line);

	if (heading) {return { text: shortLine(trimmed), kind: "heading" };}

	const gitDiff = /^diff --git a\/.+ b\/(.+)$/.exec(trimmed);

	if (gitDiff) {return { text: shortLine(gitDiff[1] ?? ""), diffName: gitDiff[1] ?? "", kind: "diff" };}

	const plusFile = /^\+\+\+ b\/(.+)$/.exec(trimmed);

	if (plusFile) {return { text: shortLine(plusFile[1] ?? ""), diffName: plusFile[1] ?? "", kind: "diff" };}

	const minusFile = /^--- a\/(.+)$/.exec(trimmed);

	if (minusFile) {return { text: shortLine(minusFile[1] ?? ""), diffName: minusFile[1] ?? "", kind: "diff" };}

	// A label printed between commands: a run of border characters at the start of the
	// line, as agents print them (`== one`, `--- two`, a bare `===`), with or without a
	// closing run after the words.
	if (trimmed === "--- /dev/null" || trimmed === "+++ /dev/null") {return undefined;}

	if (/^[=\-*~_]{2,}(?:\s+.*)?\s*$/.test(line) || /^[=\-*~_]{2,}.*[=\-*~_]{2,}$/.test(line)) {
		return { text: shortLine(trimmed), kind: "label" };
	}

	if (line.length >= 3 && line.length <= 80 && /^[A-Z0-9][A-Z0-9 _-]*$/.test(line) && /[A-Z]/.test(line)) {
		return { text: shortLine(trimmed), kind: "label" };
	}

	return undefined;
}

/** An evenly spaced sample of `count` entries from `items`, its first and last
 * included, so a list that cannot hold every landmark of a tier still names landmarks
 * from the tier's whole span rather than only from its beginning. */
function spreadSample<T>(items: Array<T>, count: number): Array<T> {
	if (count >= items.length) {return [...items];}

	if (count <= 1) {
		const first = items[0];

		return first !== undefined ? [first] : [];
	}

	const sampled: Array<T> = [];

	for (let index = 0; index < count; index++) {
		const item = items[Math.round((index * (items.length - 1)) / (count - 1))];

		if (item !== undefined) {sampled.push(item);}
	}

	return sampled;
}

/** The list entries for the hidden lines `lines`, whose first line is line
 * `firstLineNumber` of the whole text, within a byte budget. A diff's file names come
 * first, then the labels printed between commands, then headings, each tier in line
 * order, so neither a diff's names nor the labels an agent printed to mark the parts
 * of its output are crowded out by the `#` comment lines of the scripts it printed,
 * which in a joined output otherwise fill the list from the top. A run of neighbouring
 * `#` lines lists once, its first line: in a script that run is a comment block, and
 * headings in a text stand apart. A tier that does not fit whole is sampled evenly
 * over its span, so the list still reaches the hidden part's later lines. A diff file
 * name repeated within eight lines (a diff header names it on its `diff --git`, `---`
 * and `+++` lines) is listed once. A closing count is added when the budget left
 * landmarks unlisted. */
function landmarkEntries(lines: Array<string>, firstLineNumber: number, budget: number): Array<string> {
	type Found = { entry: string; kind: Landmark["kind"] };

	const found: Array<Found> = [];
	let lastDiffName: string | undefined;
	let lastDiffLine = 0;
	let previousWasHashLine = false;

	for (const [offset, line] of lines.entries()) {
		const landmark = landmarkOf(line);
		const isHashLine = line.startsWith("#");

		if (!landmark || (landmark.kind === "heading" && previousWasHashLine)) {
			previousWasHashLine = isHashLine;
			continue;
		}

		previousWasHashLine = isHashLine;

		const lineNumber = firstLineNumber + offset;

		if (landmark.diffName !== undefined && landmark.diffName === lastDiffName && lineNumber - lastDiffLine <= 8) {continue;}

		if (landmark.diffName !== undefined) {
			lastDiffName = landmark.diffName;
			lastDiffLine = lineNumber;
		}

		found.push({ entry: `line ${lineNumber}: ${landmark.text}`, kind: landmark.kind });
	}

	const costOf = (items: Array<Found>): number => items.reduce((sum, item) => sum + byteLength(item.entry), 0) + Math.max(0, items.length - 1);

	const totalCost = costOf(found);
	const allowance = totalCost > budget ? budget - byteLength(`... and ${found.length} more landmarks`) - 1 : budget;

	const entries: Array<string> = [];
	let used = 0;

	for (const kind of ["diff", "label", "heading"] as const) {
		const tier = found.filter((item) => item.kind === kind);
		const remaining = allowance - used - (entries.length > 0 && tier.length > 0 ? 1 : 0);

		if (remaining <= 0) {continue;}

		let picked = tier;

		if (costOf(tier) > remaining) {
			const average = tier.reduce((sum, item) => sum + byteLength(item.entry) + 1, 0) / tier.length;
			let count = Math.min(tier.length - 1, Math.max(1, Math.floor(remaining / average)));

			while (count > 1 && costOf(spreadSample(tier, count)) > remaining) {count -= 1;}

			picked = costOf(spreadSample(tier, count)) <= remaining ? spreadSample(tier, count) : [];
		}

		for (const item of picked) {
			used += byteLength(item.entry) + (entries.length > 0 ? 1 : 0);
			entries.push(item.entry);
		}
	}

	const omitted = found.length - entries.length;

	if (omitted > 0) {
		const note = `... and ${omitted} more ${omitted === 1 ? "landmark" : "landmarks"}`;

		if (used + byteLength(note) + (entries.length > 0 ? 1 : 0) <= budget) {
			entries.push(note);
		}
	}

	return entries;
}

/** What a notice is built from: the text it shows the beginning and ending of (the whole
 * result, or the part that could be stored), the whole result's byte and line totals
 * when pi reported them, the file the notice names, whether that file holds the whole
 * result, the note saying what is missing when it does not, and whether the named file
 * is the file a read opened rather than a stored copy, and the command's exit status
 * line when the shown text does not already end with it. */
type NoticeInput = {
	shownText: string;
	totalBytes: number;
	totalLines: number;
	storedPath: string;
	complete: boolean;
	missingNote: string;
	fileItself: boolean;
	statusLine: string;
};

/** The notice an agent receives in place of an over-limit result, and the line of the
 * shown text reading on from it begins at. Assembled so its byte size stays inside
 * NOTICE_MAX: the frame (header, markers and teaching text) is measured first with its
 * numbers at their longest, the hidden list takes at most LIST_MAX of what is left,
 * and the first and last lines share the rest. Returns undefined when even the frame
 * cannot fit, so the handler passes the result on as it came. */
function noticeOf(input: NoticeInput): { text: string; firstHiddenLine: number } | undefined {
	const shownLines = displayLines(input.shownText);

	const assemble = (head: string, hiddenSection: string, tail: string, firstHidden: number, hiddenStart: number, hiddenEnd: number): string => {
		const header = input.complete
			? input.fileItself
				? `File over the 48,000-byte limit (${input.totalBytes} bytes, ${input.totalLines} lines): ${input.storedPath} holds the whole file. Showing its first lines and its last lines. Read on from line ${firstHidden} with offset=${firstHidden} for whole pages of it.`
				: `Tool result over the 48,000-byte limit (${input.totalBytes} bytes, ${input.totalLines} lines), stored in ${input.storedPath}, which holds the whole result. Showing its first lines and its last lines.`
			: `Tool result over the 48,000-byte limit (${input.totalBytes} bytes, ${input.totalLines} lines), but only part of it could be stored, in ${input.storedPath}. ${input.missingNote} The stored file does not hold the whole result. Showing its first lines and its last lines.`;

		const footer = `Retrieve more from ${input.fileItself ? input.storedPath : "the stored file"} with ordinary commands: matched lines with grep -n 'pattern' '${input.storedPath}', counts with wc -l and grep -c, first lines with head -n 50, and last lines with tail -n 50. Read a hidden range with sed -n '${hiddenStart},${hiddenEnd}p' '${input.storedPath}'.`;

		const parts = [header, "--- first lines ---", head, "--- lines hidden between the first lines and the last lines ---", hiddenSection, "--- last lines ---", tail];

		if (input.statusLine !== "") {parts.push(input.statusLine);}

		parts.push(footer);

		return parts.join("\n");
	};

	const framePlaceholder = `${input.totalLines} lines are hidden here (lines 1-${input.totalLines} of ${input.totalLines}).`;
	const frame = assemble("", framePlaceholder, "", input.totalLines, 1, input.totalLines);
	const frameBytes = byteLength(frame);

	if (frameBytes > NOTICE_MAX) {return undefined;}

	const listReserve = Math.min(LIST_MAX, NOTICE_MAX - frameBytes);
	const budget = NOTICE_MAX - frameBytes - listReserve;
	const head = pickLines(input.shownText, Math.floor(budget / 2), true);
	const tail = pickLines(input.shownText, budget - Math.floor(budget / 2), false);
	// A line cut in the middle at either edge is part of the hidden part: the range
	// starts and ends at the cut lines, so fetching the range brings them whole.
	const hiddenStartIndex = Math.max(0, head.taken - (head.clipped ? 1 : 0));
	const hiddenEndIndex = Math.max(hiddenStartIndex, shownLines.length - tail.taken + (tail.clipped ? 1 : 0));
	const hiddenLines = shownLines.slice(hiddenStartIndex, hiddenEndIndex);

	const statement = hiddenLines.length > 1
		? `${hiddenLines.length} lines are hidden here (lines ${hiddenStartIndex + 1}-${hiddenEndIndex} of ${shownLines.length}).`
		: hiddenLines.length === 1
			? `1 line is hidden here (line ${hiddenStartIndex + 1} of ${shownLines.length}).`
			: "No whole line is hidden here; the middle of a shown long line is hidden here.";

	const entriesBudget = Math.max(0, listReserve - byteLength(statement) - 1);
	const entries = landmarkEntries(hiddenLines, hiddenStartIndex + 1, entriesBudget);
	const hiddenSection = entries.length > 0 ? `${statement}\n${entries.join("\n")}` : statement;
	const firstHiddenLine = Math.min(Math.max(hiddenStartIndex + 1, 1), Math.max(shownLines.length, 1));
	const text = assemble(head.text, hiddenSection, tail.text, firstHiddenLine, hiddenStartIndex + 1, Math.max(hiddenStartIndex + 1, hiddenEndIndex));

	if (byteLength(text) > NOTICE_MAX) {return undefined;}

	return { text, firstHiddenLine };
}

/** The byte offset each line of a text begins at, for cutting whole pages out of a file
 * exactly: line one's start, then the offset after every newline. */
function lineStarts(text: string): Array<number> {
	const starts = [0];

	for (let at = text.indexOf("\n"); at >= 0; at = text.indexOf("\n", at + 1)) {
		starts.push(at + 1);
	}

	return starts;
}

/** How a read of a file with pi's read tool is answered: pass pi's result on (`pass`),
 * fall back to the ordinary over-limit path (`fallback`), or replace it with `text`. */
type ReadOutcome = { kind: "pass" } | { kind: "fallback" } | { kind: "text"; text: string };

/** The path spellings pi's read tool tries for one given path, in its order: as
 * written, then the macOS screenshot space, decomposed-accent and curly-apostrophe
 * forms, then the same again with Unicode spaces as plain ones. */
function spellingsOf(value: string): Array<string> {
	return [
		value,
		value.replaceAll(/ (AM|PM)\./gi, "\u202F$1."),
		value.normalize("NFD"),
		value.replaceAll("'", "\u2019"),
		value.normalize("NFD").replaceAll("'", "\u2019"),
	];
}

/** A path with every Unicode space in it as a plain space, as a model that typed one
 * where the name holds the other would write it. */
function withPlainSpaces(value: string): string {
	return value.replaceAll(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, " ");
}

function pathSpellings(pathValue: string): Array<string> {
	return [...spellingsOf(pathValue), ...spellingsOf(withPlainSpaces(pathValue))];
}

/** Resolves one spelling as pi resolves a read path: a leading `@` stripped, `~`
 * expanded to the home folder, a `file://` URL decoded, then made absolute against
 * the working directory. */
function resolveReadSpelling(spelling: string, cwd: string): string {
	let value = spelling.startsWith("@") ? spelling.slice(1) : spelling;

	if (value === "~") {
		value = homedir();
	} else if (value.startsWith("~/")) {
		value = join(homedir(), value.slice(2));
	}

	if (value.startsWith("file://")) {
		try {
			value = fileURLToPath(value);
		} catch {
			// Not a file URL after all: resolve it as written below.
		}
	}

	return resolve(cwd, value);
}

/** The read tool's input, as the handler reads it: a path and optionally the line to
 * start reading from and how many lines to read. */
type ReadInput = { path?: unknown; offset?: unknown; limit?: unknown };

/** Answers a read tool result over the limit from the file itself. An explicit offset
 * reads on from a line: that page comes whole, whole lines up to the limit, with the
 * line to go on from when more of the file follows, so the pages put together equal
 * the file. A first read of a file over the limit gets the notice, naming the file
 * itself. A file of the limit or less that pi cut by lines comes whole. Anything the
 * file on disk cannot answer falls back. */
function readOutcome(input: ReadInput, cwd: string, original: string): ReadOutcome {
	const pathValue: unknown = input.path;

	if (!isString(pathValue)) {return { kind: "fallback" };}

	const offset: unknown = input.offset;
	const limit: unknown = input.limit;

	if (offset !== undefined && !isNumber(offset)) {return { kind: "fallback" };}

	if (limit !== undefined && !isNumber(limit)) {return { kind: "fallback" };}

	let resolved = "";
	let fileText: string | undefined;

	for (const spelling of pathSpellings(pathValue)) {
		const candidate = resolveReadSpelling(spelling, cwd);

		if (candidate === resolved) {continue;}

		resolved = candidate;

		try {
			fileText = readFileSync(candidate, "utf8");
			break;
		} catch {
			// This spelling names nothing readable: pi tries the next spelling too.
		}
	}

	if (fileText === undefined) {return { kind: "fallback" };}

	const totalLines = lineCount(fileText);

	if (offset !== undefined || limit !== undefined) {
		if (offset !== undefined && !Number.isInteger(offset)) {return { kind: "fallback" };}

		if (limit !== undefined && (!Number.isInteger(limit) || limit < 0)) {return { kind: "fallback" };}

		// Pi reads an offset of 0 or below as the start of the file, so it and no offset begin alike.
		const startLine = offset !== undefined && offset > 0 ? offset : 1;

		if (startLine > totalLines) {return { kind: "fallback" };}

		const starts = lineStarts(fileText);
		const startIndex = startLine - 1;
		const endIndex = limit === undefined ? totalLines : Math.min(totalLines, startIndex + limit);

		if (endIndex <= startIndex) {return { kind: "fallback" };}

		const selectedBytes = byteLength(fileText.slice(starts[startIndex] ?? 0, starts[endIndex] ?? fileText.length));

		// Pi shows a selection whole when it holds at most 2,000 lines and at most
		// pi's own larger byte limit, so a selection within this package's limit and
		// that line count is already whole as pi showed it, its own note included.
		if (selectedBytes <= LIMIT && endIndex - startIndex <= 2000) {return { kind: "pass" };}

		// The first line of the page alone is over the limit, so no whole page can begin
		// there: show its beginning, say the rest of the line is missing from this page
		// and how to fetch it from the file, and name the next line to go on from.
		const clippedLineOutcome = (): ReadOutcome => {
			const lineStart = starts[startIndex] ?? 0;
			const lineEnd = starts[startIndex + 1] ?? fileText.length;
			const nextLine = startLine + 1;
			const fetch = `Fetch the rest of it from ${resolved} with sed -n '${startLine}p' '${resolved}' and head or tail for the part you need.`;

			const footer = nextLine <= totalLines
				? `\n\n[Line ${startLine} alone is over the 48,000-byte limit, so only its beginning is shown here and the rest of the line is missing from this page. ${fetch} Use offset=${nextLine} to continue.]`
				: `\n\n[Line ${startLine} alone is over the 48,000-byte limit, so only its beginning is shown here and the rest of the line is missing from this page. ${fetch}]`;

			const budget = LIMIT - byteLength(footer) - byteLength("…");

			if (budget <= 0) {return { kind: "fallback" };}

			return { kind: "text", text: `${bytesWithin(fileText.slice(lineStart, lineEnd), budget, true)}…${footer}` };
		};

		let taken = 0;
		let pageBytes = 0;

		while (startIndex + taken < endIndex) {
			const lineBytes = byteLength(fileText.slice(starts[startIndex + taken] ?? 0, starts[startIndex + taken + 1] ?? fileText.length));

			if (pageBytes + lineBytes > LIMIT) {break;}

			pageBytes += lineBytes;
			taken += 1;
		}

		if (taken === 0) {return clippedLineOutcome();}

		const footerFor = (takenCount: number): string => {
			const nextLine = startIndex + takenCount + 1;

			return nextLine <= totalLines
				? `\n\n[Showing lines ${startLine}-${nextLine - 1} of ${totalLines}. Use offset=${nextLine} to continue.]`
				: "";
		};

		let footer = footerFor(taken);

		while (taken > 0 && pageBytes + byteLength(footer) > LIMIT) {
			taken -= 1;
			pageBytes -= byteLength(fileText.slice(starts[startIndex + taken] ?? 0, starts[startIndex + taken + 1] ?? fileText.length));
			footer = footerFor(taken);
		}

		if (taken === 0) {return clippedLineOutcome();}

		const body = fileText.slice(starts[startIndex] ?? 0, starts[startIndex + taken] ?? fileText.length);

		return { kind: "text", text: body + footer };
	}


	if (byteLength(fileText) <= LIMIT) {
		return original === fileText ? { kind: "pass" } : { kind: "text", text: fileText };
	}

	const notice = noticeOf({
		shownText: fileText,
		totalBytes: byteLength(fileText),
		totalLines,
		storedPath: resolved,
		complete: true,
		missingNote: "",
		fileItself: true,
		statusLine: "",
	});

	return notice ? { kind: "text", text: notice.text } : { kind: "fallback" };
}

export default function toolResultCap(pi: ExtensionAPI): void {
	let storedCount = 0;

	pi.on("tool_result", (event, ctx) => {
		const texts: Array<string> = [];
		let hasNonText = false;

		for (const part of event.content) {
			if (part.type === "text") {
				texts.push(part.text);
			} else {
				hasNonText = true;
			}
		}

		if (texts.length === 0) {return undefined;}

		const original = texts.join("\n");

		// The replacement for the result's text: the first text part carries it, later
		// text parts drop, and non-text parts pass through beside it. Omitting
		// structuredContent is deliberate: the notice no longer matches what it
		// described, so pi drops it rather than sending both.
		const withText = (replacement: string) => {
			const content: typeof event.content = [];
			let replaced = false;

			for (const part of event.content) {
				if (part.type === "text") {
					if (!replaced) {
						content.push({ type: "text", text: replacement });
						replaced = true;
					}
				} else {
					content.push(part);
				}
			}

			return { content };
		};

		// Pi's answer for an image it could not show is a short text note with no image
		// part: passing it on beats answering it with the file's raw bytes.
		const isImageNote = original.startsWith("Read image file");

		if (event.toolName === "read" && !hasNonText && !isImageNote) {
			const outcome = readOutcome(event.input, ctx.cwd, original);

			if (outcome.kind === "pass") {return undefined;}

			if (outcome.kind === "text") {return withText(outcome.text);}
		}

		const cut: PiCut = { truncated: false };
		const details: unknown = event.details;

		if (isObject(details)) {
			if ("fullOutputPath" in details && isString(details.fullOutputPath)) {cut.fullOutputPath = details.fullOutputPath;}

			if ("fullOutputError" in details && isString(details.fullOutputError)) {cut.fullOutputError = details.fullOutputError;}

			const truncation: unknown = "truncation" in details ? details.truncation : undefined;

			if (isObject(truncation)) {
				if ("truncated" in truncation && truncation.truncated === true) {cut.truncated = true;}

				if ("totalLines" in truncation && isNumber(truncation.totalLines)) {cut.totalLines = truncation.totalLines;}

				if ("totalBytes" in truncation && isNumber(truncation.totalBytes)) {cut.totalBytes = truncation.totalBytes;}

				if ("outputLines" in truncation && isNumber(truncation.outputLines)) {cut.outputLines = truncation.outputLines;}
			}
		}

		const suffix = piSuffixOf(original, event.toolName, event.isError);

		// Pi's own showing notice is read off the text only when pi's details tell
		// nothing about a cut, which is the timeout and abort path (pi throws, and the
		// result's details come back empty): when details do tell of a cut they are
		// authoritative, and output that merely resembles pi's notice is the command's own.
		const detailsToldNothing = cut.fullOutputPath === undefined && cut.fullOutputError === undefined && cut.totalLines === undefined && !cut.truncated;

		if (detailsToldNothing) {
			if (cut.fullOutputPath === undefined) {cut.fullOutputPath = suffix.fullOutputPath;}

			if (cut.fullOutputError === undefined) {cut.fullOutputError = suffix.fullOutputError;}

			if (cut.totalLines === undefined) {cut.totalLines = suffix.totalLines;}

			if (suffix.fullOutputPath !== undefined || suffix.fullOutputError !== undefined || suffix.totalLines !== undefined) {
				cut.truncated = true;
			}
		}

		let fullText = original;
		let complete = !cut.truncated;
		let recovered = false;

		if (cut.fullOutputPath !== undefined) {
			try {
				fullText = readFileSync(cut.fullOutputPath, "utf8");
				complete = true;
				recovered = true;
			} catch {
				// The file pi saved cannot be read: the text this package saw is all
				// there is, and when pi cut it the notice below says what is missing.
				complete = !cut.truncated;
			}
		}

		const structured: unknown = event.structuredContent;

		const structuredStatus = isObject(structured) && "exit_code" in structured && isNumber(structured.exit_code)
			? `Command exited with code ${structured.exit_code}`
			: "";

		const recoveredStatus = event.isError ? (suffix.statusLine !== "" ? suffix.statusLine : structuredStatus) : "";

		if (complete && byteLength(fullText) <= LIMIT) {
			if (!recovered) {return undefined;}

			return withText(fullText + (recoveredStatus !== "" ? `\n\n${recoveredStatus}` : ""));
		}

		storedCount += 1;

		let sessionId = "";

		try {
			sessionId = ctx.sessionManager.getSessionId();
		} catch {
			// No session id to read: the process id names the folder below instead.
		}

		const folder = join(tmpdir(), `tool-result-cap-${safeName(sessionId || String(process.pid))}`);
		const storedPath = join(folder, `${storedCount}-${safeName(event.toolCallId)}.txt`);

		try {
			mkdirSync(folder, { recursive: true });
			writeFileSync(storedPath, fullText, "utf8");
		} catch {
			return undefined;
		}

		const shownTotalLines = lineCount(fullText);

		const notice = noticeOf({
			shownText: fullText,
			totalBytes: complete ? byteLength(fullText) : (cut.totalBytes ?? byteLength(fullText)),
			totalLines: complete ? shownTotalLines : (cut.totalLines ?? shownTotalLines),
			storedPath,
			complete,
			missingNote: complete ? "" : missingNoteOf(cut),
			fileItself: false,
			statusLine: recovered ? recoveredStatus : "",
		});

		if (!notice) {return undefined;}

		return withText(notice.text);
	});
}
