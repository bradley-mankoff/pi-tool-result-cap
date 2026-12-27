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
 *   { "read": "..." }   call the read tool with this path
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

type Step = { text: string } | { bash: string } | { read: string };

/** Whether a parsed JSON value is one scripted step. */
function isStep(value: unknown): value is Step {
	if (typeof value !== "object" || value === null) {return false;}

	return ("text" in value && typeof value.text === "string")
		|| ("bash" in value && typeof value.bash === "string")
		|| ("read" in value && typeof value.read === "string");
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

		const toolCall: ToolCall = "read" in step
			? { type: "toolCall", id, name: "read", arguments: { path: step.read } }
			: { type: "toolCall", id, name: "bash", arguments: { command: step.bash } };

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
