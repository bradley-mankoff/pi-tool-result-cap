/**
 * The tool-result limit: one limit of 48,000 bytes for every tool result. A result of
 * that size or less reaches the model whole, whatever tool made it and however the
 * command was joined. A longer result reaches the model as a notice of at most 16,384
 * bytes holding its first lines, its last lines and, between them, a list of what the
 * hidden part holds (headings, the file names of a diff, labels printed between
 * commands) with line numbers; when the hidden part holds no such line the list says
 * how many lines are hidden. The whole result is stored in a file the notice names,
 * including the part pi itself cut before the extension saw it; where the whole could
 * not be stored the notice says what is missing, and where nothing could be stored the
 * result passes on as it came. A file opened with the read tool is named itself, and
 * reading on from a line gives whole pages of up to 48,000 bytes, each naming the line
 * to go on from. A failed result keeps its last lines in the notice.
 *
 * The seam is the extension boundary pi already provides: pi in RPC mode with the extension
 * loaded by path and the test provider in tests/fixtures/ at the model edge, scripted to make
 * the tool calls an agent would make. What the model receives is read from the requests the
 * provider recorded, and a stored file is read at the path the notice names, so no test
 * reaches inside the extension.
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const root = path.resolve(import.meta.dirname, "..");
const extension = path.join(root, "extensions", "tool-result-cap.ts");
const testProvider = path.join(root, "tests", "fixtures", "tool-result-cap-test-provider.ts");

/** One folder for everything these tests write, the stored results included: pi takes its
 * scratch area from TMPDIR, so removing this folder at the end leaves nothing behind. */
const scratch = fs.mkdtempSync(path.join(tmpdir(), "pi-tool-result-cap-"));

process.env.TMPDIR = scratch;

after(() => {
	fs.rmSync(scratch, { recursive: true, force: true });
});

/** The one limit for every tool result, in bytes. */
const LIMIT = 48_000;

/** The most bytes a notice for an over-limit result may take the model. */
const NOTICE_MAX = 16_384;

/** The most bytes the list of hidden landmarks inside a notice may take. */
const LIST_MAX = 4096;

/** One model request the test provider answered: the text of each message it was sent. */
type Request = { messages: Array<string> };

type Machine = {
	dir: string;
	home: string;
	repo: string;
	agentDir: string;
	log: string;
	script: string;
	tmpdirOverride?: string;
};

/** One temporary Mac for one test: a repo pi runs in, a home pi runs with, and the paths
 * the provider's log and script live at. Nothing is scripted yet: the caller writes the
 * files its call needs and the replies the provider is to make. */
function bareMachine(): Machine {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(scratch, "machine-")));
	const home = path.join(dir, "home");
	const repo = path.join(dir, "repo");
	fs.mkdirSync(home, { recursive: true });
	fs.mkdirSync(repo, { recursive: true });
	fs.mkdirSync(path.join(dir, "pi-agent"), { recursive: true });

	return {
		dir,
		home,
		repo,
		agentDir: path.join(dir, "pi-agent"),
		log: path.join(dir, "requests.jsonl"),
		script: path.join(dir, "script.json"),
	};
}

/** One temporary Mac for one test whose scripted call is a bash command printing a payload
 * file (to its error output, failing, when `failed`). */
function makeMachine(payload: string, failed: boolean): Machine {
	const machine = bareMachine();
	const payloadFile = path.join(machine.dir, "payload.txt");
	fs.writeFileSync(payloadFile, payload);

	const printer = failed
		? `import sys; sys.stderr.write(open(sys.argv[1], encoding="utf-8").read()); sys.exit(1)`
		: `import sys; sys.stdout.write(open(sys.argv[1], encoding="utf-8").read())`;

	const command = `python3 -c '${printer}' '${payloadFile}'`;
	fs.writeFileSync(machine.script, `${JSON.stringify([{ bash: command }, { text: "answered" }])}\n`);

	return machine;
}

/** Runs git in the test's own scratch repo with a fixed identity passed on the command
 * line, so no test writes a git config anywhere. */
function gitIn(repo: string, args: Array<string>): string {
	return execFileSync("git", ["-C", repo, "-c", "user.name=Cap Test", "-c", "user.email=cap-test@example.invalid", ...args], { encoding: "utf8" });
}

/** Makes the test's scratch repo a git repo whose one commit adds `files`. */
function commitFiles(repo: string, files: Record<string, string>): void {
	gitIn(repo, ["init", "--quiet"]);

	for (const [name, content] of Object.entries(files)) {
		fs.writeFileSync(path.join(repo, name), content);
	}

	gitIn(repo, ["add", "."]);
	gitIn(repo, ["commit", "--quiet", "-m", "add files"]);
}

/** The JSON values a parsed protocol record can hold. */
type JsonValue = string | number | boolean | null | Array<JsonValue> | { [key: string]: JsonValue };

/** A parsed protocol record, whose type the test reads. */
type JsonRecord = Record<string, JsonValue>;

/** A guard that checks a parsed protocol record before the test reads its type. */
function isRecord(value: unknown): value is JsonRecord {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A guard that checks a parsed request before the test reads its messages. */
function isRequest(value: unknown): value is Request {
	return isRecord(value) && Array.isArray(value.messages);
}

/** Wait the given number of milliseconds, for polling a session. */
const sleep = (ms: number): Promise<void> =>
	new Promise((resolve) => {
		setTimeout(resolve, ms);
	});

/** The requests the test provider has answered so far, oldest first. */
const readRequests = (log: string): Array<Request> => {
	if (!fs.existsSync(log)) {return [];}

	return fs
		.readFileSync(log, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => {
			const parsed: unknown = JSON.parse(line);

			if (!isRequest(parsed)) {
				throw new Error("the provider did not record a request");
			}

			return parsed;
		});
};

type Session = {
	prompt: (message: string) => void;
	waitForRequests: (count: number) => Promise<Array<Request>>;
	waitForSettled: (count: number) => Promise<void>;
	stop: () => Promise<void>;
};

/** A pi session in RPC mode with the extension under test and the scripted provider. */
function startPi(machine: Machine): Session {
	const env: NodeJS.ProcessEnv = {
		...process.env,
		HOME: machine.home,
		PI_CODING_AGENT_DIR: machine.agentDir,
		PI_SKIP_VERSION_CHECK: "1",
		PI_OFFLINE: "1",
		PI_TELEMETRY: "0",
		TOOL_RESULT_CAP_TEST_LOG: machine.log,
		TOOL_RESULT_CAP_TEST_SCRIPT: machine.script,
	};

	if (machine.tmpdirOverride !== undefined) {
		env.TMPDIR = machine.tmpdirOverride;
	}

	const child: ChildProcess = spawn(
		"pi",
		["--mode", "rpc", "-ne", "-ns", "-np", "-nc", "--no-mcp", "-t", "read,bash,edit,write,grep,find,ls", "-e", extension, "-e", testProvider, "--model", "tool-result-cap-test/reply"],
		{ cwd: machine.repo, stdio: ["pipe", "pipe", "pipe"], env },
	);

	child.stdin?.on("error", () => {});

	let buffer = "";
	let settled = 0;
	let stderr = "";
	child.stdout!.setEncoding("utf8");
	child.stdout!.on("data", (chunk: string) => {
		buffer += chunk;
		let newline = buffer.indexOf("\n");

		while (newline >= 0) {
			const line = buffer.slice(0, newline).replace(/\r$/, "");
			buffer = buffer.slice(newline + 1);
			newline = buffer.indexOf("\n");

			if (!line) {continue;}

			const parsed: unknown = JSON.parse(line);

			if (isRecord(parsed) && parsed.type === "agent_settled") {settled += 1;}
		}
	});
	child.stderr!.setEncoding("utf8");
	child.stderr!.on("data", (chunk: string) => {
		stderr += chunk;
	});

	const prompt = (message: string): void => {
		child.stdin!.write(`${JSON.stringify({ type: "prompt", message })}\n`);
	};

	const waitForRequests = async (count: number): Promise<Array<Request>> => {
		const start = Date.now();

		for (;;) {
			const requests = readRequests(machine.log);

			if (requests.length >= count) {return requests;}

			if (Date.now() - start > 20_000) {
				throw new Error(`the provider saw ${requests.length} requests, not ${count}\n${stderr}`);
			}

			await sleep(20);
		}
	};

	const waitForSettled = async (count: number): Promise<void> => {
		const start = Date.now();

		for (;;) {
			if (settled >= count) {return;}

			if (Date.now() - start > 20_000) {
				throw new Error(`pi settled ${settled} runs, not ${count}\n${stderr}`);
			}

			await sleep(20);
		}
	};

	const stop = async (): Promise<void> => {
		child.stdin!.end();
		await new Promise<void>((resolve) => {
			const timer = setTimeout(() => {
				child.kill("SIGKILL");
				resolve();
			}, 5000);

			child.once("exit", () => {
				clearTimeout(timer);
				resolve();
			});
		});
	};

	return { prompt, waitForRequests, waitForSettled, stop };
}

/** The tool-result text the model received for one call: the message in the second
 * request that carries the call's first marker, never the prompt. */
function receivedResult(requests: Array<Request>, marker: string): string {
	const second = requests[1];

	if (!second) {throw new Error("the provider saw no second request");}

	const found = second.messages.find((message) => message.includes(marker));

	if (found === undefined) {
		throw new Error(`no message in the second request carries ${marker}; messages were ${JSON.stringify(second.messages)}`);
	}

	return found;
}

/** The stored file's path as the notice names it: the first absolute `.txt` path token. */
function storedPathOf(notice: string): string {
	const match = /\/[^\s'"]+\.txt/.exec(notice);

	if (!match) {throw new Error(`the notice names no stored file path: ${notice}`);}

	return match[0];
}

/** The hidden part of a notice: the text between its hidden-lines marker and its
 * last-lines marker. */
function hiddenSectionOf(notice: string): string {
	const startMarker = "--- lines hidden between the first lines and the last lines ---";
	const start = notice.indexOf(startMarker);

	if (start < 0) {throw new Error(`the notice has no hidden-lines marker: ${notice}`);}

	const end = notice.indexOf("--- last lines ---", start);

	if (end < 0) {throw new Error(`the notice has no last-lines marker after its hidden lines: ${notice}`);}

	return notice.slice(start + startMarker.length, end);
}

/** Runs one synthetic payload through one real pi session and returns the tool-result
 * text the model received in reply and the test's temporary Mac, with the session stopped. */
async function runPayload(payload: string, marker: string, failed = false): Promise<{ received: string; machine: Machine }> {
	const machine = makeMachine(payload, failed);
	const pi = startPi(machine);

	try {
		pi.prompt("Run the command and report what it printed.");
		const requests = await pi.waitForRequests(2);
		await pi.waitForSettled(1);

		return { received: receivedResult(requests, marker), machine };
	} finally {
		await pi.stop();
	}
}

/** Runs one scripted tool call through one real pi session and returns the tool-result
 * text the model received in reply and the test's temporary Mac, with the session stopped.
 * `build` writes the files the call needs into the temporary Mac and returns the provider's
 * scripted replies for the call, so a test scripts the exact call an agent would make. */
async function runScripted(marker: string, build: (machine: Machine) => Array<unknown>): Promise<{ received: string; machine: Machine }> {
	const machine = bareMachine();
	const steps = build(machine);
	fs.writeFileSync(machine.script, `${JSON.stringify(steps)}\n`);
	const pi = startPi(machine);

	try {
		pi.prompt("Make the call and report what it printed.");
		const requests = await pi.waitForRequests(2);
		await pi.waitForSettled(1);

		return { received: receivedResult(requests, marker), machine };
	} finally {
		await pi.stop();
	}
}

/** One numbered payload line of exactly `contentBytes` characters (no newline): the line's
 * number, then filler. A caller-supplied first line replaces line one's text. */
function payloadLine(tag: string, number: number, contentBytes: number, firstText?: string): string {
	const head = firstText ?? `${tag}-${String(number).padStart(4, "0")}`;

	assert.ok(head.length <= contentBytes, `the line head ${head} fits its ${contentBytes} bytes`);

	return head + "x".repeat(contentBytes - head.length);
}

/** Lines of exactly 100 bytes each (99 characters plus a newline): numbered lines,
 * with a heading at every 300th line. */
function hundredByteLines(count: number): Array<string> {
	const lines: Array<string> = [];

	for (let number = 1; number <= count; number++) {
		if (number % 300 === 0) {
			lines.push(payloadLine("line", number, 99, `# Heading at line ${String(number)}`));
		} else {
			lines.push(payloadLine("line", number, 99));
		}
	}

	return lines;
}

/** A payload of exactly `totalBytes` bytes: numbered lines of about `bytesPerLine` bytes
 * each (newline included), the last line sized to land on the total. The first line begins
 * with the tag's FIRST marker and the last line ends with its LAST marker. */
function exactPayload(tag: string, totalBytes: number, bytesPerLine: number): string {
	const firstText = `${tag}-FIRST-LINE payload beginning`;
	const lastText = `${tag}-LAST-LINE payload ending`;
	const lines: Array<string> = [firstText];
	let used = firstText.length + 1;
	let number = 2;

	while (totalBytes - used - (lastText.length + 1) > bytesPerLine + 1) {
		lines.push(payloadLine(tag, number, bytesPerLine - 1));
		used += bytesPerLine;
		number += 1;
	}

	const middleBytes = totalBytes - used - (lastText.length + 1);

	if (middleBytes > 1) {
		lines.push(payloadLine(tag, number, middleBytes - 1));
	} else if (middleBytes === 1) {
		lines.push("");
	}

	lines.push(lastText);

	const payload = `${lines.join("\n")}\n`;
	assert.equal(Buffer.byteLength(payload, "utf8"), totalBytes, "the synthetic payload is exactly the size its test asked for");

	return payload;
}

/** The byte size of a piece of text as pi would send it, in UTF-8. */
function byteLength(text: string): number {
	return Buffer.byteLength(text, "utf8");
}

/** Writes `matches` matching lines to a.txt in the machine's repo and returns the exact
 * text pi's grep tool prints for them: `a.txt:<line>: <content>` per line, joined with
 * newlines. Every content line holds `contentBytes + 8` characters to begin with; the
 * caller pads the last line so the whole output is the size the test asked for. */
function grepFixture(machine: Machine, matches: number, contentBytes: number): string {
	const contents: Array<string> = [];

	for (let number = 1; number <= matches; number++) {
		contents.push(payloadLine("match", number, contentBytes));
	}

	fs.writeFileSync(path.join(machine.repo, "a.txt"), `${contents.join("\n")}\n`);

	return contents.map((content, index) => `a.txt:${String(index + 1)}: ${content}`).join("\n");
}

void test("a result of 47,000 bytes from a search reaches the model whole", async () => {
	let expected = "";

	const { received } = await runScripted("match-0001", (machine) => {
		expected = grepFixture(machine, 600, 66);
		// Pad the last content line so the grep output is exactly 47,000 bytes.
		const contents = fs.readFileSync(path.join(machine.repo, "a.txt"), "utf8").split("\n");
		const lastIndex = contents.length - 2;
		const deficit = 47_000 - byteLength(expected);
		contents[lastIndex] = `${contents[lastIndex]}${"y".repeat(deficit)}`;
		fs.writeFileSync(path.join(machine.repo, "a.txt"), contents.join("\n"));
		expected = grepFixtureText(contents.slice(0, -1));

		return [{ grep: { pattern: "match-", path: machine.repo, limit: 5000 } }, { text: "answered" }];
	});

	assert.equal(byteLength(expected), 47_000, "the synthetic search result is exactly 47,000 bytes");
	assert.equal(received, expected, "the search result reaches the model whole, byte for byte");
	assert.ok(!received.includes("over the 48,000-byte limit"), "no notice replaces a result under the limit");
});

/** The exact text pi's grep tool prints for a.txt holding the given content lines. */
function grepFixtureText(contents: Array<string>): string {
	return contents.map((content, index) => `a.txt:${String(index + 1)}: ${content}`).join("\n");
}

void test("a result of 47,000 bytes from several commands joined in one call reaches the model whole", async () => {
	const payload = exactPayload("joined", 47_000 - byteLength("JOINED-START\nJOINED-END\n"), 46);
	const expected = `JOINED-START\n${payload}JOINED-END\n`;
	assert.equal(byteLength(expected), 47_000, "the synthetic joined output is exactly 47,000 bytes");

	const { received } = await runScripted("JOINED-START", (machine) => {
		const payloadFile = path.join(machine.dir, "payload.txt");
		fs.writeFileSync(payloadFile, payload);
		const printer = `import sys; sys.stdout.write(open(sys.argv[1], encoding="utf-8").read())`;

		return [{ bash: `echo JOINED-START; python3 -c '${printer}' '${payloadFile}'; echo JOINED-END` }, { text: "answered" }];
	});

	assert.equal(received, expected, "the joined output reaches the model whole, byte for byte");
});

void test("a result of 47,000 bytes from the read tool reaches the model whole, even over pi's own line limit", async () => {
	const payload = exactPayload("readfile", 47_000, 16);
	assert.ok(payload.split("\n").length - 1 > 2000, "the synthetic file holds more lines than pi itself shows at once");

	const { received } = await runScripted("readfile-FIRST-LINE", (machine) => {
		const file = path.join(machine.repo, "notes.txt");
		fs.writeFileSync(file, payload);

		return [{ read: file }, { text: "answered" }];
	});

	assert.equal(received, payload, "the file reaches the model whole, byte for byte");
});

void test("a result of exactly the limit reaches the model unchanged, and one under it does too", async () => {
	const atLimit = `AT-LIMIT-${"a".repeat(LIMIT - "AT-LIMIT-".length)}`;
	assert.equal(byteLength(atLimit), LIMIT, "the synthetic result is exactly at the limit");

	const first = await runPayload(atLimit, "AT-LIMIT-");
	assert.equal(first.received, atLimit, "a result at the limit passes unchanged");

	const second = await runPayload("UNDER-LIMIT small result\nwith two lines", "UNDER-LIMIT");
	assert.equal(second.received, "UNDER-LIMIT small result\nwith two lines", "a result under the limit passes unchanged");
});

void test("a result over the limit reaches the model as a notice holding its first lines, last lines, size, line count and stored path, and the stored file holds it whole outside the working tree", async () => {
	const payload = exactPayload("generic", 49_000, 50);
	assert.ok(payload.split("\n").length - 1 >= 900, "the synthetic result holds hundreds of lines");

	const { received: notice, machine } = await runPayload(payload, "generic-FIRST-LINE");

	assert.ok(byteLength(notice) <= NOTICE_MAX, `the notice fits inside 16,384 bytes: ${byteLength(notice)}`);
	assert.ok(notice.includes("generic-FIRST-LINE payload beginning"), "the notice holds the first line");
	assert.ok(notice.includes("generic-LAST-LINE payload ending"), "the notice holds the last line");
	assert.ok(notice.includes(String(byteLength(payload))), "the notice names the total byte size");
	assert.ok(notice.includes(`${payload.trimEnd().split("\n").length} lines`), "the notice names the line count");
	assert.ok(!notice.includes("generic-0500"), "the middle of the result stays out of the notice");
	assert.ok(notice.includes("holds the whole"), "the notice says its file holds the whole result");

	const storedPath = storedPathOf(notice);
	assert.equal(fs.readFileSync(storedPath, "utf8"), payload, "the stored file holds the full original text");

	const realStoredPath = fs.realpathSync(storedPath);

	assert.ok(realStoredPath.startsWith(fs.realpathSync(tmpdir())), `the stored file sits under the system scratch area: ${storedPath}`);
	assert.ok(!realStoredPath.startsWith(machine.dir), "the stored file sits outside the working tree");
});

void test("the notice names how to retrieve more and no longer advises sending a Scout", async () => {
	const payload = exactPayload("teaching", 49_000, 50);
	const { received: notice } = await runPayload(payload, "teaching-FIRST-LINE");

	assert.ok(notice.includes("grep -n"), "the notice names the command that retrieves matched lines");
	assert.ok(notice.includes("wc -l"), "the notice names the command that retrieves counts");
	assert.ok(notice.includes("head -n"), "the notice names the command that retrieves first lines");
	assert.ok(notice.includes("tail -n"), "the notice names the command that retrieves last lines");
	assert.ok(!notice.includes("Scout"), "the notice no longer advises sending a Scout");
});

void test("text over the limit with no heading, diff file or label says how many lines are hidden", async () => {
	const payload = exactPayload("plain", 60_000, 50);
	const { received: notice } = await runPayload(payload, "plain-FIRST-LINE");
	const hidden = hiddenSectionOf(notice);
	const countMatch = /(\d+) lines are hidden/.exec(hidden);

	assert.ok(byteLength(notice) <= NOTICE_MAX, "the notice fits inside 16,384 bytes");
	assert.ok(countMatch !== null, `the hidden part says how many lines are hidden: ${JSON.stringify(hidden)}`);
	assert.ok(Number(countMatch?.[1]) > 500, "the hidden count covers most of the result's lines");
	assert.ok(!/line \d+:/.test(hidden), "no landmark is listed for text that holds none");
	assert.equal(fs.readFileSync(storedPathOf(notice), "utf8"), payload, "the stored file holds the whole result");
});

/** One version of a Python file: every tenth line a value assignment holding `tag`,
 * the rest comment lines. Two versions with different tags differ only on the value
 * lines, so their diff carries comment lines as context between the changes. */
function pythonFileLines(tag: string, count: number): string {
	const lines: Array<string> = [];

	for (let number = 1; number <= count; number++) {
		if (number % 10 === 0) {
			const head = `value_${String(number)} = "${tag}" `;

			lines.push(head + "x".repeat(Math.max(0, 55 - head.length)));
		} else {
			const head = `# comment ${String(number)} `;

			lines.push(head + "x".repeat(Math.max(0, 55 - head.length)));
		}
	}

	return `${lines.join("\n")}\n`;
}

void test("a diff of more than 200,000 bytes arrives as a notice listing the hidden files with their line numbers", async () => {
	let expectedDiff = "";

	const { received: notice } = await runScripted("diff --git a/one.py", (machine) => {
		commitFiles(machine.repo, {
			"one.py": pythonFileLines("old-one", 2400),
			"two.py": pythonFileLines("old-two", 2400),
		});
		fs.writeFileSync(path.join(machine.repo, "one.py"), pythonFileLines("new-one", 2400));
		fs.writeFileSync(path.join(machine.repo, "two.py"), pythonFileLines("new-two", 2400));
		expectedDiff = gitIn(machine.repo, ["diff"]);

		return [{ bash: "git diff" }, { text: "answered" }];
	});

	const diffLines = expectedDiff.split("\n");
	const secondFileLine = diffLines.indexOf("diff --git a/two.py b/two.py") + 1;
	const hidden = hiddenSectionOf(notice);

	assert.ok(byteLength(expectedDiff) > 200_000, `the synthetic diff is over 200,000 bytes: ${byteLength(expectedDiff)}`);
	assert.ok(secondFileLine > 100, "the second file's diff begins deep in the diff, past any shown beginning");
	assert.ok(byteLength(notice) <= NOTICE_MAX, `the notice fits inside 16,384 bytes: ${byteLength(notice)}`);
	assert.ok(byteLength(hidden) <= LIST_MAX, `the hidden list fits inside 4,096 bytes: ${byteLength(hidden)}`);
	assert.ok(notice.includes("diff --git a/one.py b/one.py"), "the notice holds the diff's first line");
	assert.ok(notice.includes(diffLines.at(-2) ?? ""), "the notice holds the diff's last line");
	assert.ok(hidden.includes(`line ${String(secondFileLine)}: two.py`), `the hidden list names the second file at its line: ${JSON.stringify(hidden)}`);
	assert.ok(!hidden.includes("# comment"), "comment lines in the diff are not listed as headings ahead of the file names");
	assert.equal(fs.readFileSync(storedPathOf(notice), "utf8"), expectedDiff, "the stored file holds the whole diff, including the part pi itself cut");
});

void test("a Markdown text of more than 200,000 bytes arrives as a notice listing its hidden headings", async () => {
	// Every 40th line is a heading; all lines are 58 bytes including the newline.
	const lines: Array<string> = [];

	for (let number = 1; number <= 3600; number++) {
		if (number % 40 === 0) {
			lines.push(payloadLine("filler", number, 57, `# Heading at line ${String(number)}`));
		} else {
			lines.push(payloadLine("filler", number, 57));
		}
	}

	const payload = `${lines.join("\n")}\n`;
	assert.ok(byteLength(payload) > 200_000, `the synthetic Markdown text is over 200,000 bytes: ${byteLength(payload)}`);

	const { received: notice } = await runScripted("filler-0001", (machine) => {
		const file = path.join(machine.repo, "doc.md");
		fs.writeFileSync(file, payload);

		return [{ bash: `cat '${file}'` }, { text: "answered" }];
	});

	const hidden = hiddenSectionOf(notice);

	assert.ok(byteLength(notice) <= NOTICE_MAX, `the notice fits inside 16,384 bytes: ${byteLength(notice)}`);
	assert.ok(byteLength(hidden) <= LIST_MAX, `the hidden list fits inside 4,096 bytes: ${byteLength(hidden)}`);
	assert.ok(notice.includes(lines.at(0) ?? ""), "the notice holds the text's first line");
	assert.ok(notice.includes(lines.at(-1) ?? ""), "the notice holds the text's last line");
	assert.ok(hidden.includes("line 2000: # Heading at line 2000"), `the hidden list names a heading from deep in the text at its line: ${JSON.stringify(hidden)}`);
	assert.equal(fs.readFileSync(storedPathOf(notice), "utf8"), payload, "the stored file holds the whole text, including the part pi itself cut");
});

void test("joined commands list the labels printed between them that the notice hides", async () => {
	const partOne = exactPayload("partone", 40_000, 50);
	const partTwo = exactPayload("parttwo", 40_000, 50);
	const partThree = exactPayload("partthree", 40_000, 50);
	const expected = `== one\n${partOne}===two===\n${partTwo}--- three\n${partThree}`;
	const labelLine = expected.split("\n").indexOf("===two===") + 1;

	const { received: notice } = await runScripted("== one", (machine) => {
		const files = ["one.txt", "two.txt", "three.txt"].map((name, index) => {
			const file = path.join(machine.repo, name);
			fs.writeFileSync(file, [partOne, partTwo, partThree][index] ?? "");

			return file;
		});

		return [{ bash: `echo "== one"; cat '${files[0]}'; echo "===two==="; cat '${files[1]}'; echo "--- three"; cat '${files[2]}'` }, { text: "answered" }];
	});

	const hidden = hiddenSectionOf(notice);

	assert.ok(byteLength(expected) > LIMIT, "the synthetic joined output is over the limit");
	assert.ok(labelLine > 100, "the second label sits deep in the output, past any shown beginning");
	assert.ok(byteLength(notice) <= NOTICE_MAX, `the notice fits inside 16,384 bytes: ${byteLength(notice)}`);
	assert.ok(hidden.includes(`line ${String(labelLine)}: ===two===`), `the hidden list names the label at its line: ${JSON.stringify(hidden)}`);
	assert.equal(fs.readFileSync(storedPathOf(notice), "utf8"), expected, "the stored file holds the whole joined output");
});

/** One script-shaped part of a joined output: 240 `#` comment lines, then 240 code lines. */
function scriptPart(tag: string): string {
	const lines: Array<string> = [];

	for (let number = 1; number <= 240; number++) {
		lines.push(payloadLine("filler", number, 55, `# comment ${tag} ${String(number)}`));
	}

	for (let number = 1; number <= 240; number++) {
		lines.push(payloadLine(tag, number, 55));
	}

	return `${lines.join("\n")}\n`;
}

void test("joined commands printing scripts list the labels between them, not the scripts' comment lines", async () => {

	const parts = [scriptPart("one"), scriptPart("two"), scriptPart("three"), scriptPart("four")];
	const labels = ["== one", "== two", "== three", "== four"];
	const expected = labels.map((label, index) => `${label}\n${parts[index] ?? ""}`).join("");
	const expectedLines = expected.split("\n");

	const { received: notice } = await runScripted("== one", (machine) => {
		const files = parts.map((part, index) => {
			const file = path.join(machine.repo, `part${String(index + 1)}.sh`);
			fs.writeFileSync(file, part);

			return file;
		});

		return [{ bash: files.map((file, index) => `echo "${labels[index] ?? ""}"; cat '${file}'`).join("; ") }, { text: "answered" }];
	});

	const hidden = hiddenSectionOf(notice);

	assert.ok(byteLength(expected) > LIMIT, "the synthetic joined scripts are over the limit");
	assert.ok(byteLength(notice) <= NOTICE_MAX, `the notice fits inside 16,384 bytes: ${byteLength(notice)}`);
	assert.ok(byteLength(hidden) <= LIST_MAX, `the hidden list fits inside 4,096 bytes: ${byteLength(hidden)}`);

	for (const label of labels.slice(1)) {
		const labelLine = expectedLines.indexOf(label) + 1;
		assert.ok(labelLine > 100, `the label ${label} sits deep in the output, past any shown beginning`);
		assert.ok(hidden.includes(`line ${String(labelLine)}: ${label}`), `the hidden list names ${label} at its line: ${JSON.stringify(hidden)}`);
	}

	assert.equal(fs.readFileSync(storedPathOf(notice), "utf8"), expected, "the stored file holds the whole joined output");
});

void test("a long script opened with the read tool lists landmarks from its whole length, one for a run of comment lines", async () => {
	const lines: Array<string> = [];

	for (let block = 1; block <= 22; block++) {
		for (let comment = 1; comment <= 40; comment++) {
			lines.push(payloadLine("filler", lines.length + 1, 55, `# block comment ${String(block)}-${String(comment)}`));
		}

		for (let number = 1; number <= 60; number++) {
			lines.push(payloadLine(`code${String(block)}`, number, 55));
		}
	}

	const finalSectionLine = lines.length + 1;
	lines.push(payloadLine("filler", finalSectionLine, 55, "# final section marker"));

	for (let number = 1; number <= 100; number++) {
		lines.push(payloadLine("tail", number, 55));
	}

	const fileContent = `${lines.join("\n")}\n`;
	assert.ok(byteLength(fileContent) > 120_000, `the synthetic script is over 120,000 bytes: ${byteLength(fileContent)}`);

	const secondInRun = lines.findIndex((line) => line.startsWith("# block comment 10-2")) + 1;
	assert.ok(secondInRun > 100, "the second comment of a deep block sits past any shown beginning");

	const { received: notice } = await runScripted("# block comment 1-1", (machine) => {
		const file = path.join(machine.repo, "script.sh");
		fs.writeFileSync(file, fileContent);

		return [{ read: { path: file } }, { text: "answered" }];
	});

	const hidden = hiddenSectionOf(notice);

	assert.ok(byteLength(notice) <= NOTICE_MAX, `the notice fits inside 16,384 bytes: ${byteLength(notice)}`);
	assert.ok(byteLength(hidden) <= LIST_MAX, `the hidden list fits inside 4,096 bytes: ${byteLength(hidden)}`);
	assert.ok(notice.includes("script.sh"), "the notice names the file itself");
	assert.ok(finalSectionLine > 0.9 * lines.length, "the final section stands in the last tenth of the file");
	assert.ok(hidden.includes(`line ${String(finalSectionLine)}: # final section marker`), `the hidden list names a landmark from the whole length of the file: ${JSON.stringify(hidden)}`);
	assert.ok(!hidden.includes(`line ${String(secondInRun)}: # block comment 10-2`), "a run of neighbouring comment lines lists once, not once per line");
});

void test("a shell command that prints 300,000 bytes leads to a notice whose file holds all 300,000", async () => {
	const payload = exactPayload("huge", 300_000, 50);
	const { received: notice } = await runPayload(payload, "huge-FIRST-LINE");

	assert.ok(byteLength(notice) <= NOTICE_MAX, `the notice fits inside 16,384 bytes: ${byteLength(notice)}`);
	assert.ok(notice.includes("huge-FIRST-LINE payload beginning"), "the notice holds the first line pi itself would have cut away");
	assert.ok(notice.includes("huge-LAST-LINE payload ending"), "the notice holds the last line");
	assert.ok(notice.includes("holds the whole"), "the notice says its file holds everything");

	const stored = fs.readFileSync(storedPathOf(notice));

	assert.equal(stored.byteLength, 300_000, "the stored file holds all 300,000 bytes");
	assert.ok(stored.equals(Buffer.from(payload, "utf8")), "the stored file equals what the command printed, byte for byte");
});

void test("where pi cut a search result before the extension saw it, the notice says what is missing from the stored file", async () => {
	let expectedOutput = "";

	const { received: notice } = await runScripted("match-0001", (machine) => {
		expectedOutput = grepFixture(machine, 900, 78);

		return [{ grep: { pattern: "match-", path: machine.repo, limit: 5000 } }, { text: "answered" }];
	});

	assert.ok(byteLength(expectedOutput) > 51_200, `the synthetic search result is over what pi itself passes on: ${byteLength(expectedOutput)}`);
	assert.ok(byteLength(notice) <= NOTICE_MAX, `the notice fits inside 16,384 bytes: ${byteLength(notice)}`);
	assert.ok(notice.includes("does not hold the whole result"), "the notice says its stored file does not hold the whole result");
	assert.ok(notice.includes("missing"), "the notice says what is missing");
	assert.ok(notice.includes("900 lines"), "the notice names the whole result's line count, which pi reported");

	const stored = fs.readFileSync(storedPathOf(notice), "utf8");

	assert.ok(byteLength(stored) < byteLength(expectedOutput), "the stored file holds only the part pi showed, so it is shorter than the whole result");
});

void test("a result that cannot be stored passes on as it came", async () => {
	const payload = exactPayload("unstorable", 49_000, 50);
	const machine = makeMachine(payload, false);
	const blocker = path.join(machine.dir, "blocker");
	fs.writeFileSync(blocker, "a file, so no folder can be made under it");
	machine.tmpdirOverride = path.join(blocker, "sub");

	const pi = startPi(machine);

	try {
		pi.prompt("Run the command and report what it printed.");
		const requests = await pi.waitForRequests(2);
		await pi.waitForSettled(1);
		const received = receivedResult(requests, "unstorable-FIRST-LINE");

		assert.equal(received, payload, "the over-limit result reaches the model as it came when it cannot be stored");
	} finally {
		await pi.stop();
	}
});

void test("a file of 120,000 bytes opened with the read tool gives a notice naming the file itself, and reading on from a line gives whole pages that put together equal the file", async () => {
	// 1,200 lines of exactly 100 bytes each, headings at lines 300, 600 and 900.
	const lines: Array<string> = [];

	for (let number = 1; number <= 1200; number++) {
		if (number % 300 === 0) {
			lines.push(payloadLine("line", number, 99, `# Heading at line ${String(number)}`));
		} else {
			lines.push(payloadLine("line", number, 99));
		}
	}

	const fileContent = `${lines.map((line) => `${line}\n`).join("")}`;
	assert.equal(byteLength(fileContent), 120_000, "the synthetic file is exactly 120,000 bytes");

	const machine = bareMachine();
	const file = path.join(machine.repo, "big.txt");
	fs.writeFileSync(file, fileContent);
	fs.writeFileSync(machine.script, `${JSON.stringify([
		{ read: { path: file } },
		{ read: { path: file, offset: 1 } },
		{ follow: file },
		{ follow: file },
		{ follow: file },
		{ follow: file },
	])}\n`);

	const pi = startPi(machine);

	try {
		pi.prompt("Read the file and report what it holds.");
		const requests = await pi.waitForRequests(5);
		await pi.waitForSettled(1);

		const notice = receivedResult(requests, "line-0001");
		const hidden = hiddenSectionOf(notice);

		assert.ok(byteLength(notice) <= NOTICE_MAX, `the notice fits inside 16,384 bytes: ${byteLength(notice)}`);
		assert.ok(notice.includes(file), "the notice names the file itself");
		assert.ok(notice.includes("holds the whole file"), "the notice says the file itself holds the whole file");
		assert.equal(storedPathOf(notice), file, "the path the notice names is the file itself, not a stored copy");
		assert.ok(hidden.includes("line 900: # Heading at line 900"), `the hidden list names a heading from the whole length at its line: ${JSON.stringify(hidden)}`);

		const goOn = /offset=(\d+)/.exec(notice);

		assert.ok(goOn !== null, "the notice names the line to read on from");
		assert.ok(Number(goOn?.[1]) > 1, "the line to go on from is past the shown beginning");

		// The pages: requests 3, 4 and 5 carry the first, second and last pages.
		const pageOf = (request: Request): string => {
			const found = [...request.messages].reverse().find((message) => message.includes("[Showing lines") || message.includes("# Heading at line 1200"));

			if (found === undefined) {
				throw new Error(`no page in a request: ${JSON.stringify(request.messages)}`);
			}

			return found;
		};

		const pages = [requests[2], requests[3], requests[4]].map((request) => {
			if (!request) {throw new Error("a page request is missing");}

			return pageOf(request);
		});

		for (const page of pages) {
			assert.ok(byteLength(page) <= LIMIT, `each page fits inside the limit: ${byteLength(page)} bytes`);
		}

		const firstFooterOffset = /offset=(\d+)/.exec(pages[0] ?? "");

		assert.ok(firstFooterOffset !== null, "the first page names the line to go on from");

		const bodies = pages.map((page) => page.replace(/\n\n\[Showing lines[^\]]*\]$/, ""));

		assert.ok((bodies[1] ?? "").startsWith(`${lines[Number(firstFooterOffset?.[1]) - 1]}\n`), "the second page begins at the line the first page named");
		assert.equal(bodies.join(""), fileContent, "the pages put together equal the file");
		assert.ok(!(pages[2] ?? "").includes("[Showing lines"), "the last page carries no line to go on from");
	} finally {
		await pi.stop();
	}
});

void test("a failed command over the limit keeps the last lines of its output in the notice", async () => {
	const filler = exactPayload("failedcmd", 100_000, 50);
	const payload = `${filler}ERROR synthetic failure at the end of the result\n`;
	const { received: notice } = await runPayload(payload, "failedcmd-FIRST-LINE", true);

	assert.ok(byteLength(notice) <= NOTICE_MAX, `the notice fits inside 16,384 bytes: ${byteLength(notice)}`);
	assert.ok(notice.includes("ERROR synthetic failure at the end of the result"), "the error text at the ending stays visible in the notice");
	assert.ok(notice.includes("failedcmd-FIRST-LINE payload beginning"), "the notice still holds the first line");
	assert.ok(notice.includes("Command exited with code 1"), "the notice keeps the command's exit status, which the recovered output does not hold");
});

void test("a multi-line result ending in a newline whose last line is very long keeps its ending in the notice", async () => {
	const lines: Array<string> = ["FIRST-LINE tool result beginning"];

	for (let number = 1; number <= 1100; number++) {
		lines.push(payloadLine("filler", number, 49));
	}

	lines.push(`${"x".repeat(3000)} LAST-LINE-END tool result ending`);
	const payload = `${lines.join("\n")}\n`;
	assert.ok(byteLength(payload) > LIMIT, "the synthetic result is over the limit");

	const { received: notice } = await runPayload(payload, "FIRST-LINE");

	assert.ok(byteLength(notice) <= NOTICE_MAX, "the notice fits inside the limit");
	assert.ok(notice.includes("FIRST-LINE tool result beginning"), "the notice holds the first line");
	assert.ok(notice.includes("LAST-LINE-END tool result ending"), "the notice holds the ending of the very long last line, past the trailing empty line");
});

void test("a result that is one very long line reaches the model as a notice holding its beginning and its ending", async () => {
	const payload = `LONG-LINE-BEGIN ${"é".repeat(30_000)} LONG-LINE-END`;
	assert.ok(byteLength(payload) > LIMIT, "the synthetic long line is over the limit");

	const { received: notice } = await runPayload(payload, "LONG-LINE-BEGIN");

	assert.ok(byteLength(notice) <= NOTICE_MAX, "the notice fits inside the limit in bytes");
	assert.ok(notice.includes("LONG-LINE-BEGIN"), "the notice holds the beginning of the long line");
	assert.ok(notice.includes("LONG-LINE-END"), "the notice holds the ending of the long line");
	assert.ok(notice.includes(String(byteLength(payload))), "the notice names the total byte size");
	assert.ok(notice.includes("1 line"), "the notice names the line count of one");
	assert.ok(notice.includes("…"), "the cut in the long line is marked where it was cut");
	assert.ok(/1 line is hidden/.test(notice), "the hidden part names the cut long line instead of starting after it");
	assert.equal(fs.readFileSync(storedPathOf(notice), "utf8"), payload, "the stored file holds the whole long line");
});

void test("a command that times out over pi's own limit still gets a notice whose file holds the whole output, keeping the timeout", async () => {
	const payload = exactPayload("timeoutcmd", 300_000, 50);

	const { received: notice } = await runScripted("timeoutcmd-FIRST-LINE", (machine) => {
		const file = path.join(machine.dir, "payload.txt");
		fs.writeFileSync(file, payload);

		return [{ bash: { command: `cat '${file}'; sleep 30`, timeout: 2 } }, { text: "answered" }];
	});

	assert.ok(byteLength(notice) <= NOTICE_MAX, `the notice fits inside 16,384 bytes: ${byteLength(notice)}`);
	assert.ok(notice.includes("timeoutcmd-FIRST-LINE payload beginning"), "the notice holds the first line pi itself would have cut away");
	assert.ok(notice.includes("holds the whole"), "the notice says its file holds everything, recovered from the path pi's own message named");
	assert.ok(notice.includes("Command timed out after 2 seconds"), "the notice keeps the timeout pi reported");
	assert.equal(fs.readFileSync(storedPathOf(notice), "utf8"), payload, "the stored file equals what the command printed before it timed out");
});

void test("a long file read by its ~ path gets the notice naming the file itself", async () => {
	const lines = hundredByteLines(1200);
	const fileContent = `${lines.map((line) => `${line}\n`).join("")}`;
	assert.equal(byteLength(fileContent), 120_000, "the synthetic file is exactly 120,000 bytes");

	const { received: notice, machine } = await runScripted("line-0001", (machine) => {
		fs.writeFileSync(path.join(machine.home, "big.md"), fileContent);

		return [{ read: "~/big.md" }, { text: "answered" }];
	});

	const hidden = hiddenSectionOf(notice);

	assert.ok(byteLength(notice) <= NOTICE_MAX, `the notice fits inside 16,384 bytes: ${byteLength(notice)}`);
	assert.ok(notice.includes(path.join(machine.home, "big.md")), "the notice names the file itself, ~ expanded as pi expands it");
	assert.ok(notice.includes("holds the whole file"), "the notice says the file itself holds the whole file");
	assert.ok(hidden.includes("line 900: # Heading at line 900"), `the hidden list names a heading from the whole length at its line: ${JSON.stringify(hidden)}`);
});

void test("a long file read by @ path gets the file's own notice, and reading on from a line by its ~ path gives a whole page", async () => {
	const lines = hundredByteLines(1200);
	const fileContent = `${lines.map((line) => `${line}\n`).join("")}`;

	const first = await runScripted("line-0001", (machine) => {
		fs.writeFileSync(path.join(machine.repo, "big.md"), fileContent);

		return [{ read: "@big.md" }, { text: "answered" }];
	});

	assert.ok(first.received.includes(path.join(first.machine.repo, "big.md")), "the notice names the file itself, @ stripped as pi strips it");
	assert.ok(first.received.includes("holds the whole file"), "the notice says the file itself holds the whole file");

	const second = await runScripted("line-0200", (machine) => {
		fs.writeFileSync(path.join(machine.home, "big.md"), fileContent);

		return [{ read: { path: "~/big.md", offset: 200 } }, { text: "answered" }];
	});

	assert.ok((second.received.split("\n").at(0) ?? "") === lines[199], "the page begins at the line read on from");
	assert.ok(second.received.includes("Use offset=679 to continue"), "the page names the line to go on from: 479 whole 100-byte lines fit the limit with its footer");
	assert.ok(byteLength(second.received) <= LIMIT, `the page fits inside the limit: ${byteLength(second.received)} bytes`);
	assert.ok(!second.received.includes("does not hold"), "the page is the file's own, not a partial stored copy");
});

void test("a long file read with only a limit gives a whole first page naming the line to go on from", async () => {
	const lines = hundredByteLines(1200);
	const fileContent = `${lines.map((line) => `${line}\n`).join("")}`;

	const { received } = await runScripted("line-0001", (machine) => {
		fs.writeFileSync(path.join(machine.repo, "big.md"), fileContent);

		return [{ read: { path: path.join(machine.repo, "big.md"), limit: 1000 } }, { text: "answered" }];
	});

	assert.ok((received.split("\n").at(0) ?? "") === lines[0], "the page begins at the file's first line");
	assert.ok(received.includes("Use offset=480 to continue"), "the page names the line to go on from: 479 whole 100-byte lines fit the limit with its footer");
	assert.ok(byteLength(received) <= LIMIT, `the page fits inside the limit: ${byteLength(received)} bytes`);
});

void test("a long file read with offset 0 gives a whole first page, as pi reads offset 0 as the start of the file", async () => {
	const lines = hundredByteLines(1200);
	const fileContent = `${lines.map((line) => `${line}\n`).join("")}`;

	for (const call of [{ offset: 0 }, { offset: 0, limit: 1000 }, { offset: -3 }]) {
		const { received } = await runScripted("line-0001", (machine) => {
			fs.writeFileSync(path.join(machine.repo, "big.md"), fileContent);

			return [{ read: { path: path.join(machine.repo, "big.md"), ...call } }, { text: "answered" }];
		});

		assert.ok((received.split("\n").at(0) ?? "") === lines[0], "the page begins at the file's first line");
		assert.ok(received.includes("Use offset=480 to continue"), "the page names the line to go on from, as a read from offset 1 does");
		assert.ok(byteLength(received) <= LIMIT, `the page fits inside the limit: ${byteLength(received)} bytes`);
		assert.ok(!received.includes("does not hold") && !received.includes("the rest is missing"), "the page comes from the file itself, not a partial stored copy");
	}

	// A file under the limit that pi cuts by lines alone also comes whole from offset 0.
	const manyLines: Array<string> = [];

	for (let number = 1; number <= 3000; number++) {
		manyLines.push(payloadLine("many", number, 12));
	}

	const manyContent = `${manyLines.map((line) => `${line}\n`).join("")}`;
	assert.ok(byteLength(manyContent) <= LIMIT, "the synthetic file is under the limit");

	const whole = await runScripted("many-0001", (machine) => {
		fs.writeFileSync(path.join(machine.repo, "many.md"), manyContent);

		return [{ read: { path: path.join(machine.repo, "many.md"), offset: 0 } }, { text: "answered" }];
	});

	assert.equal(whole.received, manyContent, "the whole file reaches the model from offset 0, lines pi cut included");
});

void test("a read notice whose shown beginning cuts a long second line names that line to read on from and marks the cut", async () => {
	const filler: Array<string> = [];

	for (let number = 1; number <= 800; number++) {
		filler.push(payloadLine("filler", number, 99));
	}

	const fileContent = `${["short first line", "x".repeat(49_000), ...filler].join("\n")}\n`;
	assert.ok(byteLength(fileContent) > LIMIT, "the synthetic file is over the limit");

	const { received: notice } = await runScripted("short first line", (machine) => {
		fs.writeFileSync(path.join(machine.repo, "longline.md"), fileContent);

		return [{ read: path.join(machine.repo, "longline.md") }, { text: "answered" }];
	});

	const goOn = /offset=(\d+)/.exec(notice);

	assert.ok(goOn !== null, "the notice names the line to read on from");
	assert.equal(goOn?.[1], "2", "the line to read on from is the cut long line itself, not the line after it");
	assert.ok(notice.includes("…"), "the cut in the long line is marked where it was cut");

	const page = await runScripted("xxxxx", (machine) => {
		fs.writeFileSync(path.join(machine.repo, "longline.md"), fileContent);

		return [{ read: { path: path.join(machine.repo, "longline.md"), offset: 2 } }, { text: "answered" }];
	});

	assert.ok(page.received.startsWith("xxxxx"), "the page begins with the long line itself");
	assert.ok(page.received.includes("rest of the line is missing from this page"), "the page says the rest of the long line is missing from it");
	assert.ok(page.received.includes("Use offset=3 to continue"), "the page names the next line to go on from");
	assert.ok(page.received.includes(path.join(page.machine.repo, "longline.md")), "the page names the file to fetch the rest of the line from");
	assert.ok(byteLength(page.received) <= LIMIT, `the page fits inside the limit: ${byteLength(page.received)} bytes`);
	assert.ok(!page.received.includes("does not hold"), "the page comes from the file itself, not a partial stored copy");
});

void test("a short result quoting pi's cut message reaches the model whole, not replaced by the file it names", async () => {
	let otherPath = "";

	const { received } = await runScripted("before", (machine) => {
		otherPath = path.join(machine.dir, "other.txt");
		fs.writeFileSync(otherPath, "UNRELATED FILE CONTENT\n");

		return [{ bash: `echo before; echo "see log: [Showing lines 1-3 of 900. Full output: ${otherPath}]"; echo after` }, { text: "answered" }];
	});

	assert.equal(received, `before\nsee log: [Showing lines 1-3 of 900. Full output: ${otherPath}]\nafter\n`, "the command's own output reaches the model whole, byte for byte");
});

void test("a search result quoting pi's showing notice reaches the model whole", async () => {
	const { received } = await runScripted("Full output", (machine) => {
		fs.writeFileSync(path.join(machine.repo, "src.txt"), "Full output: /tmp/whatever]\n");

		return [{ grep: { pattern: "Full output", path: machine.repo, limit: 10 } }, { text: "answered" }];
	});

	assert.equal(received, "src.txt:1: Full output: /tmp/whatever]", "the matched line reaches the model whole");
});

void test("a timed-out command that quoted pi's cut message earlier still recovers its whole output from pi's own message", async () => {
	const payload = exactPayload("timeoutquote", 300_000, 50);
	let expected = "";

	const { received: notice } = await runScripted("see log", (machine) => {
		const otherPath = path.join(machine.dir, "other.txt");
		fs.writeFileSync(otherPath, "UNRELATED FILE CONTENT\n");
		const payloadFile = path.join(machine.dir, "payload.txt");
		fs.writeFileSync(payloadFile, payload);
		expected = `see log: [Showing lines 1-3 of 900. Full output: ${otherPath}]\n${payload}`;

		return [{ bash: { command: `echo "see log: [Showing lines 1-3 of 900. Full output: ${otherPath}]"; cat '${payloadFile}'; sleep 30`, timeout: 2 } }, { text: "answered" }];
	});

	assert.ok(byteLength(notice) <= NOTICE_MAX, `the notice fits inside 16,384 bytes: ${byteLength(notice)}`);
	assert.ok(notice.includes("see log:"), "the notice holds the output's own first line");
	assert.ok(notice.includes("Command timed out after 2 seconds"), "the notice keeps the timeout pi reported");
	assert.equal(fs.readFileSync(storedPathOf(notice), "utf8"), expected, "the stored file is the command's whole output, not the unrelated file the quoted message named");
});

void test("a timed-out command that quotes pi's cut message as its last line reaches the model whole", async () => {
	for (const quote of ["see log: ", ""]) {
		let otherPath = "";

		const { received } = await runScripted("[Showing lines 1-3 of 900.", (machine) => {
			otherPath = path.join(machine.dir, "other.txt");
			fs.writeFileSync(otherPath, "UNRELATED FILE CONTENT\n");

			return [{ bash: { command: `echo "${quote}[Showing lines 1-3 of 900. Full output: ${otherPath}]"; sleep 30`, timeout: 2 } }, { text: "answered" }];
		});

		assert.ok(received.includes("[Showing lines 1-3 of 900."), `the command's own quoted line reaches the model: ${received.slice(0, 300)}`);
		assert.ok(!received.includes("UNRELATED FILE CONTENT"), "the file the quoted line names does not replace the command's output");
		assert.ok(received.includes("Command timed out after 2 seconds"), "the timeout pi reported stays with the output");
		assert.ok(!received.includes("over the 48,000-byte limit"), "a short result is not called cut");
	}

	// A quoted notice whose numbers happen to match the lines printed still names a
	// file pi never minted for this result, so it is the command's own words, not pi's.
	let otherPath = "";

	const crafted = await runScripted("filler-0", (machine) => {
		otherPath = path.join(machine.dir, "other.txt");
		fs.writeFileSync(otherPath, "UNRELATED FILE CONTENT\n");

		const filler = Array.from({ length: 9 }, (_unused, index) => `filler-${String(index)}`).join("\n");

		return [{ bash: { command: `{ printf '%s\\n' '${filler}'; echo "[Showing lines 42-51 of 51. Full output: ${otherPath}]"; sleep 30; }`, timeout: 2 } }, { text: "answered" }];
	});

	assert.ok(crafted.received.includes("filler-0"), "the command's own lines reach the model");
	assert.ok(!crafted.received.includes("UNRELATED FILE CONTENT"), "the file the quoted line names does not replace the command's output");
});

void test("a command that times out over pi's line limit still gets a notice whose file holds the whole output", async () => {
	const lines: Array<string> = [];

	for (let number = 1; number <= 3000; number++) {
		lines.push(`tl-${String(number).padStart(4, "0")} xxxxxxxx`);
	}

	// Over pi's 2,000-line showing limit but under its byte limit, with blank lines at
	// the end pi shows: the notice names lines from the whole, and the showing before
	// it holds exactly those lines.
	const payload = `${lines.join("\n")}\n\n\n`;
	assert.ok(byteLength(payload) < 51_200 && byteLength(payload) > LIMIT, "the synthetic output is over this package's limit but under pi's byte limit, so pi cuts it by lines");

	const { received: notice } = await runScripted("tl-0001", (machine) => {
		const file = path.join(machine.dir, "payload.txt");
		fs.writeFileSync(file, payload);

		return [{ bash: { command: `cat '${file}'; sleep 30`, timeout: 2 } }, { text: "answered" }];
	});

	assert.ok(notice.includes("holds the whole"), "the notice says its file holds everything, recovered from pi's own message");
	assert.ok(notice.includes("Command timed out after 2 seconds"), "the notice keeps the timeout pi reported");
	assert.equal(fs.readFileSync(storedPathOf(notice), "utf8"), payload, "the stored file equals what the command printed before it timed out");
});

void test("a command that times out printing one very long line still gets a notice whose file holds the whole output", async () => {
	const payload = `${"x".repeat(60_000)} LONG-LINE-END\n`;

	const { received: notice } = await runScripted("xxxx", (machine) => {
		const file = path.join(machine.dir, "payload.txt");
		fs.writeFileSync(file, payload);

		return [{ bash: { command: `cat '${file}'; sleep 30`, timeout: 2 } }, { text: "answered" }];
	});

	assert.ok(notice.includes("holds the whole"), "the notice says its file holds everything, recovered from pi's own message");
	assert.ok(notice.includes("Command timed out after 2 seconds"), "the notice keeps the timeout pi reported");
	assert.equal(fs.readFileSync(storedPathOf(notice), "utf8"), payload, "the stored file equals what the command printed before it timed out");
});

void test("a damaged image the read tool cannot show passes on as pi answered it", async () => {
	const { received } = await runScripted("Read image file", (machine) => {
		const file = path.join(machine.repo, "fake.png");
		// A PNG with a true header and garbage image data, over the limit in size: pi
		// detects an image and cannot process it, so it answers with a short note.

		const script = [
			"import struct, sys, binascii",
			"def chunk(t, d):",
			"    c = struct.pack('>I', len(d)) + t + d",
			"    return c + struct.pack('>I', binascii.crc32(t + d) & 0xffffffff)",
			String.raw`out = b'\x89PNG\r\n\x1a\n'`,
			"out += chunk(b'IHDR', struct.pack('>IIBBBBB', 100, 100, 8, 2, 0, 0, 0))",
			"out += chunk(b'IDAT', b'x' * 59900)",
			"out += chunk(b'IEND', b'')",
			"open(sys.argv[1], 'wb').write(out)",
		].join("\n");

		execFileSync("python3", ["-c", script, file]);

		return [{ read: file }, { text: "answered" }];
	});

	assert.ok(received.startsWith("Read image file"), "pi's own answer for the unshowable image reaches the model");
	assert.ok(byteLength(received) < 1000, `the answer stays pi's short note, not a notice over raw bytes: ${byteLength(received)} bytes`);
});
