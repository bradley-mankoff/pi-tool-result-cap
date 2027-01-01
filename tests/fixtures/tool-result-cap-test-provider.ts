/**
 * The outside service the tool-result cap tests talk to: a pi provider that makes scripted
 * replies and records the conversation each request carried, so a test reads what the model
 * would have received.
 *
 * TOOL_RESULT_CAP_TEST_LOG: a file that gets one JSON object a line per request, holding the
 * text of each message the request carried.
 *
 * TOOL_RESULT_CAP_TEST_SCRIPT: a JSON file holding an array of steps. Each request takes the
 * next step:
 *
 *   { "text": "..." }   finish with this text
 *   { "bash": "..." }   call the bash tool with this command
 *   { "bash": { "command": "...", "timeout": 2 } }   call bash with a timeout
 *   { "read": "..." }   call the read tool with this path
 *   { "read": { "path": "...", "offset": 3 } }   call the read tool from a line
 *   { "read": { "path": "...", "limit": 5 } }   call the read tool for a count of lines
 *   { "grep": { "pattern": "...", "path": "...", "limit": 5 } }   call the grep tool
 *   { "follow": "..." }   read the path from the offset the last tool result named,
 *                         or finish with text when it named none
 *
 * A request past the end of the array finishes with "done".
 */
import { appendFileSync, readFileSync } from "node:fs";
import type { ExtensionAPI, ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import type { Api, AssistantMessage, Message, Model, ToolCall, TranscriptContext } from "@earendil-works/pi-ai";

const api = "tool-result-cap-test";
const log = process.env.TOOL_RESULT_CAP_TEST_LOG ?? "/dev/null";
const scriptPath = process.env.TOOL_RESULT_CAP_TEST_SCRIPT;

type ReadCall = { path: string; offset?: number; limit?: number };

type BashCall = { command: string; timeout?: number };

type GrepCall = { pattern: string; path?: string; limit?: number };

type Step = { text: string } | { bash: string | BashCall } | { read: string | ReadCall } | { grep: GrepCall } | { follow: string };

/** Whether a parsed JSON value is one scripted read call. */
function isReadCall(value: unknown): value is ReadCall {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {return false;}

	return "path" in value && typeof value.path === "string"
		&& (!("offset" in value) || typeof value.offset === "number")
		&& (!("limit" in value) || typeof value.limit === "number");
}

/** Whether a scripted read is a bare path rather than a read call with an offset. */
function isBareReadPath(value: string | ReadCall): value is string {
	return typeof value === "string";
}

/** Whether a parsed JSON value is one scripted bash call. */
function isBashCall(value: unknown): value is BashCall {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {return false;}

	return "command" in value && typeof value.command === "string"
		&& (!("timeout" in value) || typeof value.timeout === "number");
}

/** Whether a scripted bash call is a bare command rather than a call with a timeout. */
function isBareBashCommand(value: string | BashCall): value is string {
	return typeof value === "string";
}

/** Whether a parsed JSON value is one scripted grep call. */
function isGrepCall(value: unknown): value is GrepCall {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {return false;}

	return "pattern" in value && typeof value.pattern === "string"
		&& (!("path" in value) || typeof value.path === "string")
		&& (!("limit" in value) || typeof value.limit === "number");
}

/** Whether a parsed JSON value is one scripted step. */
function isStep(value: unknown): value is Step {
	if (typeof value !== "object" || value === null) {return false;}

	return ("text" in value && typeof value.text === "string")
		|| ("bash" in value && (typeof value.bash === "string" || isBashCall(value.bash)))
		|| ("read" in value && (typeof value.read === "string" || isReadCall(value.read)))
		|| ("grep" in value && isGrepCall(value.grep))
		|| ("follow" in value && typeof value.follow === "string");
}

/** Whether a parsed JSON value is the array of steps the script file holds. */
function isStepArray(value: unknown): value is Array<Step> {
	return Array.isArray(value) && value.every(isStep);
}

const scriptJson: unknown = scriptPath ? JSON.parse(readFileSync(scriptPath, "utf8")) : [];

if (!isStepArray(scriptJson)) {
	throw new Error(`TOOL_RESULT_CAP_TEST_SCRIPT holds no array of steps: ${scriptPath}`);
}

const script: Array<Step> = scriptJson;

/** How many model requests this process has answered: each one takes the next step. */
let stepsServed = 0;

const model: ProviderModelConfig = {
	id: "reply",
	name: "reply",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 100_000,
	maxTokens: 4096,
};

const reply = (requested: Model<Api>, rest: Pick<AssistantMessage, "content" | "stopReason">): AssistantMessage => ({
	role: "assistant",
	api: requested.api,
	provider: requested.provider,
	model: requested.id,
	usage: {
		input: 1,
		output: 1,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 2,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	timestamp: Date.now(),
	...rest,
});

/** The text a message carries. */
function textOf(message: Message): string {
	if (!Array.isArray(message.content)) {return message.content;}

	return message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
}

const streamSimple = (requested: Model<Api>, context: TranscriptContext) => {
	appendFileSync(log, `${JSON.stringify({ messages: context.messages.map(textOf) })}\n`);
	const step = script[stepsServed] ?? { text: "done" };
	stepsServed += 1;
	const stream = createAssistantMessageEventStream();
	queueMicrotask(() => {
		if ("text" in step) {
			const answer = reply(requested, { content: [{ type: "text", text: step.text }], stopReason: "stop" });
			stream.push({ type: "start", partial: answer });
			stream.push({ type: "text_start", contentIndex: 0, partial: answer });
			stream.push({ type: "text_delta", contentIndex: 0, delta: step.text, partial: answer });
			stream.push({ type: "text_end", contentIndex: 0, content: step.text, partial: answer });
			stream.push({ type: "done", reason: "stop", message: answer });

			return;
		}

		const id = `call_${String(stepsServed)}`;

		let toolCall: ToolCall;

		if ("follow" in step) {
			const lastResult = [...context.messages].reverse().find((message) => message.role === "toolResult");
			const lastText = lastResult ? textOf(lastResult) : "";
			const offsetMatch = /offset=(\d+)/.exec(lastText);

			if (!offsetMatch) {
				const answer = reply(requested, { content: [{ type: "text", text: "answered" }], stopReason: "stop" });
				stream.push({ type: "start", partial: answer });
				stream.push({ type: "text_start", contentIndex: 0, partial: answer });
				stream.push({ type: "text_delta", contentIndex: 0, delta: "answered", partial: answer });
				stream.push({ type: "text_end", contentIndex: 0, content: "answered", partial: answer });
				stream.push({ type: "done", reason: "stop", message: answer });

				return;
			}

			toolCall = { type: "toolCall", id, name: "read", arguments: { path: step.follow, offset: Number(offsetMatch[1]) } };
		} else if ("read" in step) {
			toolCall = isBareReadPath(step.read)
				? { type: "toolCall", id, name: "read", arguments: { path: step.read } }
				: { type: "toolCall", id, name: "read", arguments: step.read };
		} else if ("grep" in step) {
			toolCall = { type: "toolCall", id, name: "grep", arguments: step.grep };
		} else {
			toolCall = isBareBashCommand(step.bash)
				? { type: "toolCall", id, name: "bash", arguments: { command: step.bash } }
				: { type: "toolCall", id, name: "bash", arguments: step.bash };
		}

		const answer = reply(requested, { content: [toolCall], stopReason: "toolUse" });
		stream.push({ type: "start", partial: answer });
		stream.push({ type: "toolcall_start", contentIndex: 0, partial: answer });
		stream.push({ type: "toolcall_delta", contentIndex: 0, delta: JSON.stringify(toolCall.arguments), partial: answer });
		stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial: answer });
		stream.push({ type: "done", reason: "toolUse", message: answer });
	});

	return stream;
};

export default function toolResultCapTestProvider(pi: ExtensionAPI): void {
	pi.registerProvider("tool-result-cap-test", {
		name: "Tool-result cap test provider",
		api,
		apiKey: "test-key",
		baseUrl: "http://localhost:0",
		models: [model],
		streamSimple,
	});
}
