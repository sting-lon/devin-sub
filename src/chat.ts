import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import type {
	Api,
	AssistantMessage,
	AssistantMessageEventStream,
	Model,
	SimpleStreamOptions,
	ToolCall,
	TranscriptContext,
} from "@earendil-works/pi-ai";
import {
	createAssistantMessageEventStream,
	getCurrentTools,
	getInitialSystemMessage,
	getSystemMessageText,
} from "@earendil-works/pi-ai";
import { catalogMaxOutputTokens, resolveModelUid } from "./catalog";
import {
	CLI_MAX_OUTPUT_TOKENS,
	CONNECT_END_STREAM_FLAG,
	CONNECT_GZIP_FLAG,
	DEFAULT_MAX_TOKENS,
	EXTENSION_DIR,
	UPSTREAM_BASE,
	asUuid,
	basicAuthorization,
	buildClientMetadata,
	normalizeToken,
	parseConnectTrailer,
	readConnectFrame,
	resolveUserId,
	sentryTrace,
	sessionName,
	stableUuid,
	stripTrailingSlashes,
	upstreamPost,
	wrapConnectFrame,
	type UpstreamResponse,
} from "./devin";
import { clearSignatures, rememberSignature, toPrompts } from "./transcript";
import {
	UpstreamStopReason,
	buildRequest,
	leanParametersJson,
	parseFrame,
	type ParsedFrame,
	type ToolCallDelta,
} from "./wire";

const CHAT_PATH = "/exa.api_server_pb.ApiServerService/GetChatMessage";

type FinalStopReason = "length" | "stop" | "toolUse";

interface ActiveToolCall {
	call: ToolCall;
	contentIndex: number;
	arguments: string;
}

const UPSTREAM_INVALID_ARGUMENT = /Devin upstream error.*invalid_argument/i;

export function shouldRetryWithLeanTools(error: unknown, toolCount: number, hasContent: boolean): boolean {
	if (toolCount === 0 || hasContent) return false;
	const message = error instanceof Error ? error.message : String(error);
	return UPSTREAM_INVALID_ARGUMENT.test(message);
}

function isCompleteJson(text: string): boolean {
	try {
		JSON.parse(text);
		return true;
	} catch {
		return false;
	}
}

class ResponseAccumulator {
	private started = false;
	private textIndex = -1;
	private thinkingIndex = -1;
	private thinkingClosed = false;
	private lastCall: ActiveToolCall | undefined;
	private readonly usedCallIds = new Set<string>();
	private readonly callsByUpstreamId = new Map<string, ActiveToolCall>();
	private stopReason: number | undefined;
	private signature: string | undefined;
	private readonly activeCalls: ActiveToolCall[] = [];

	constructor(
		private readonly stream: AssistantMessageEventStream,
		private readonly output: AssistantMessage,
	) {}

	get hasContent(): boolean {
		return this.started;
	}

	apply(frame: ParsedFrame): void {
		if (frame.stopReason !== undefined) this.stopReason = frame.stopReason;
		if (frame.usage.responseModel) this.output.responseModel = frame.usage.responseModel;
		if (frame.signature) {
			this.signature = frame.signature;
			rememberSignature(frame.signature, frame.signatureType);
		}
		if (frame.thinking) this.appendThinking(frame.thinking);
		if (frame.text) this.appendText(frame.text);
		for (const delta of frame.toolCalls) this.applyToolCallDelta(delta);
		if (
			frame.usage.promptTokens ||
			frame.usage.completionTokens ||
			frame.usage.cachedTokens ||
			frame.usage.cacheWriteTokens
		) {
			this.applyUsage(frame.usage);
		}
	}

	finish(): FinalStopReason {
		if (!this.started) throw new Error("Devin upstream returned no content");

		this.attachSignature();
		this.closeThinking();
		this.closeText();
		this.closeToolCalls();

		if (this.stopReason === UpstreamStopReason.contentFilter) {
			throw new Error("Devin blocked the response (content filter).");
		}

		const reason = this.resolveStopReason();
		this.output.stopReason = reason;
		return reason;
	}

	private ensureStarted(): void {
		if (this.started) return;
		this.started = true;
		this.stream.push({ type: "start", partial: this.output });
	}

	private appendThinking(delta: string): void {
		this.ensureStarted();
		if (this.thinkingIndex === -1) {
			this.thinkingIndex = this.output.content.length;
			this.output.content.push({ type: "thinking", thinking: "" });
			this.stream.push({ type: "thinking_start", contentIndex: this.thinkingIndex, partial: this.output });
		}
		const block = this.output.content[this.thinkingIndex] as { thinking: string };
		block.thinking += delta;
		this.stream.push({ type: "thinking_delta", contentIndex: this.thinkingIndex, delta, partial: this.output });
	}

	private appendText(delta: string): void {
		this.ensureStarted();
		this.closeThinking();
		if (this.textIndex === -1) {
			this.textIndex = this.output.content.length;
			this.output.content.push({ type: "text", text: "" });
			this.stream.push({ type: "text_start", contentIndex: this.textIndex, partial: this.output });
		}
		const block = this.output.content[this.textIndex] as { text: string };
		block.text += delta;
		this.stream.push({ type: "text_delta", contentIndex: this.textIndex, delta, partial: this.output });
	}

	private applyToolCallDelta(delta: ToolCallDelta): void {
		this.ensureStarted();
		this.closeThinking();
		const active = this.resolveToolCall(delta);
		if (!active) return;
		if (delta.name && !active.call.name) active.call.name = delta.name;
		if (!delta.arguments) return;

		const cumulative = Boolean(active.arguments) && delta.arguments.startsWith(active.arguments);
		const chunk = cumulative ? delta.arguments.slice(active.arguments.length) : delta.arguments;
		active.arguments = cumulative ? delta.arguments : active.arguments + delta.arguments;
		if (!chunk) return;
		this.stream.push({
			type: "toolcall_delta",
			contentIndex: active.contentIndex,
			delta: chunk,
			partial: this.output,
		});
	}

	private resolveToolCall(delta: ToolCallDelta): ActiveToolCall | undefined {
		const existing = delta.id ? this.callsByUpstreamId.get(delta.id) : undefined;
		if (delta.name) {
			const continues =
				existing &&
				(!existing.call.name || existing.call.name === delta.name) &&
				!(
					existing.arguments &&
					delta.arguments &&
					!delta.arguments.startsWith(existing.arguments) &&
					isCompleteJson(existing.arguments)
				);
			return continues ? existing : this.startToolCall(delta);
		}
		if (existing) return existing;
		if (this.lastCall) return this.lastCall;
		return delta.arguments || delta.id ? this.startToolCall(delta) : undefined;
	}

	private startToolCall(delta: ToolCallDelta): ActiveToolCall {
		const upstreamId = delta.id || randomUUID();
		let id = upstreamId;
		let n = 2;
		while (this.usedCallIds.has(id)) {
			id = `${upstreamId}_${n}`;
			n += 1;
		}
		this.usedCallIds.add(id);
		const call: ToolCall = {
			type: "toolCall",
			id,
			name: delta.name || "",
			arguments: {},
		};
		const active: ActiveToolCall = { call, contentIndex: this.output.content.length, arguments: "" };
		this.output.content.push(call);
		this.activeCalls.push(active);
		this.callsByUpstreamId.set(upstreamId, active);
		this.lastCall = active;
		this.stream.push({ type: "toolcall_start", contentIndex: active.contentIndex, partial: this.output });
		return active;
	}

	private applyUsage(usage: ParsedFrame["usage"]): void {
		if (usage.promptTokens) this.output.usage.input = usage.promptTokens;
		if (usage.completionTokens) this.output.usage.output = usage.completionTokens;
		if (usage.cachedTokens) this.output.usage.cacheRead = usage.cachedTokens;
		if (usage.cacheWriteTokens) this.output.usage.cacheWrite = usage.cacheWriteTokens;
		this.output.usage.totalTokens =
			this.output.usage.input + this.output.usage.output + this.output.usage.cacheRead + this.output.usage.cacheWrite;
	}

	private attachSignature(): void {
		if (!this.signature) return;
		const block = this.signatureTarget();
		if (!block) return;
		if (block.type === "thinking") (block as { thinkingSignature?: string }).thinkingSignature = this.signature;
		else if (block.type === "text") (block as { textSignature?: string }).textSignature = this.signature;
		else (block as { thoughtSignature?: string }).thoughtSignature = this.signature;
	}

	private signatureTarget(): { type?: string } | undefined {
		if (this.thinkingIndex !== -1) return this.output.content[this.thinkingIndex] as { type?: string };
		if (this.textIndex !== -1) return this.output.content[this.textIndex] as { type?: string };
		return this.activeCalls.at(-1)?.call;
	}

	private closeThinking(): void {
		if (this.thinkingIndex === -1 || this.thinkingClosed) return;
		this.thinkingClosed = true;
		this.attachSignature();
		const block = this.output.content[this.thinkingIndex] as { thinking: string };
		this.stream.push({
			type: "thinking_end",
			contentIndex: this.thinkingIndex,
			content: block.thinking,
			partial: this.output,
		});
	}

	private closeText(): void {
		if (this.textIndex === -1) return;
		const block = this.output.content[this.textIndex] as { text: string };
		this.stream.push({ type: "text_end", contentIndex: this.textIndex, content: block.text, partial: this.output });
	}

	private closeToolCalls(): void {
		for (const active of this.activeCalls) {
			try {
				active.call.arguments = active.arguments ? (JSON.parse(active.arguments) as ToolCall["arguments"]) : {};
			} catch {
				active.call.arguments = {};
			}
			this.stream.push({
				type: "toolcall_end",
				contentIndex: active.contentIndex,
				toolCall: active.call,
				partial: this.output,
			});
		}
	}

	private resolveStopReason(): FinalStopReason {
		if (this.activeCalls.length > 0 || this.stopReason === UpstreamStopReason.toolCalls) return "toolUse";
		if (this.stopReason === UpstreamStopReason.incomplete || this.stopReason === UpstreamStopReason.maxTokens) return "length";
		return "stop";
	}
}

interface SessionState {
	threadId: string;
	cascadeId: string;
	sessionUuid: string;
	name: string;
	turnIndex: number;
}

const TURN_STATE_FILE = join(EXTENSION_DIR, "session-turns.json");

type TurnState = Record<string, number>;

let turnState: TurnState | undefined;

function readTurnState(): TurnState {
	if (turnState) return turnState;
	try {
		turnState = existsSync(TURN_STATE_FILE) ? (JSON.parse(readFileSync(TURN_STATE_FILE, "utf8")) as TurnState) : {};
	} catch {
		turnState = {};
	}
	return turnState;
}

function persistTurn(sessionKey: string, next: number): void {
	const state = readTurnState();
	state[sessionKey] = next;
	try {
		if (!existsSync(EXTENSION_DIR)) mkdirSync(EXTENSION_DIR, { recursive: true });
		writeFileSync(TURN_STATE_FILE, JSON.stringify(state));
	} catch {
		return;
	}
}

let fallbackSessionId = randomUUID();
const sessionStates = new Map<string, SessionState>();

function nextSessionState(sessionKey: string): SessionState {
	let state = sessionStates.get(sessionKey);
	if (!state) {
		state = {
			threadId: asUuid(sessionKey, "devin-thread"),
			cascadeId: stableUuid(`devin-cascade:${sessionKey}`),
			sessionUuid: stableUuid(`devin-session:${sessionKey}`),
			name: sessionName(sessionKey),
			turnIndex: readTurnState()[sessionKey] ?? 0,
		};
		sessionStates.set(sessionKey, state);
	}
	const current = { ...state };
	state.turnIndex += 1;
	persistTurn(sessionKey, state.turnIndex);
	return current;
}

export function resetSessionState(): void {
	fallbackSessionId = randomUUID();
	sessionStates.clear();
	clearSignatures();
}

interface StreamContext {
	stream: AssistantMessageEventStream;
	output: AssistantMessage;
	model: Model<Api>;
	context: TranscriptContext;
	options?: SimpleStreamOptions;
	abortController: AbortController;
}

function toBuffer(raw: unknown, encoding?: string): Buffer | undefined {
	if (Buffer.isBuffer(raw)) return raw;
	if (raw instanceof Uint8Array) return Buffer.from(raw);
	if (typeof raw === "string") return Buffer.from(raw, encoding === "base64" ? "base64" : "utf8");
	return undefined;
}

async function postChatRequest(context: StreamContext, body: Buffer, token: string): Promise<UpstreamResponse> {
	const chatUrl = `${stripTrailingSlashes(context.model.baseUrl || UPSTREAM_BASE)}${CHAT_PATH}`;
	const headers: Array<[string, string]> = [
		["authorization", basicAuthorization(token)],
		["sentry-trace", sentryTrace()],
		["connect-content-encoding", "gzip"],
		["content-type", "application/connect+proto"],
		["connect-protocol-version", "1"],
		["accept", "*/*"],
		["accept-encoding", "gzip"],
	];
	const reserved = new Set(headers.map(([key]) => key));
	for (const [key, value] of Object.entries({ ...context.model.headers, ...context.options?.headers })) {
		if (typeof value === "string" && !reserved.has(key.toLowerCase())) headers.push([key.toLowerCase(), value]);
	}

	let payload = body;
	const instrumented = {
		url: chatUrl,
		headers: Object.fromEntries(headers),
		body: body.toString("base64"),
		encoding: "base64" as const,
	};
	const replacement = (await context.options?.onPayload?.(instrumented, context.model)) as
		| { body?: unknown; encoding?: string }
		| undefined;
	if (replacement?.body !== undefined) payload = toBuffer(replacement.body, replacement.encoding) ?? payload;

	const response = await upstreamPost(chatUrl, headers, wrapConnectFrame(payload), {
		signal: context.abortController.signal,
		fetch: context.options?.fetch,
	});
	await context.options?.onResponse?.({ status: response.status, headers: response.headers }, context.model);
	return response;
}

async function readFramePayloads(response: UpstreamResponse, onFrame: (payload: Buffer) => Promise<void>): Promise<void> {
	let pending: Buffer = Buffer.alloc(0);
	for await (const chunk of response.body) {
		pending = pending.length > 0 ? Buffer.concat([pending, chunk]) : chunk;
		for (let frame = readConnectFrame(pending); frame; frame = readConnectFrame(pending)) {
			pending = frame.rest;
			const payload = (frame.flag & CONNECT_GZIP_FLAG) !== 0 ? gunzipSync(frame.payload) : frame.payload;
			if ((frame.flag & CONNECT_END_STREAM_FLAG) !== 0) {
				const trailer = parseConnectTrailer(payload);
				if (trailer?.error) {
					const code = trailer.error.code ? ` (${trailer.error.code})` : "";
					throw new Error(`Devin upstream error${code}: ${trailer.error.message ?? "unknown"}`);
				}
			} else {
				await onFrame(payload);
			}
		}
	}
}

function finiteNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

const USER_ID_LOOKUP_TIMEOUT_MS = 3000;

async function runStream(context: StreamContext): Promise<void> {
	const rawToken = context.options?.apiKey;
	if (!rawToken) throw new Error("Not logged in to Devin. Run /login devin.");
	const token = normalizeToken(rawToken);

	const messages = context.context.messages;
	const sessionKey = context.options?.sessionId?.trim() || fallbackSessionId;
	const session = nextSessionState(sessionKey);

	const modelUid = resolveModelUid(context.model.id, context.options?.reasoning);
	context.output.responseModel = modelUid;

	const initialSystem = getInitialSystemMessage(messages);
	const tools = getCurrentTools(messages).map((tool) => ({
		name: tool.name,
		description: tool.description ?? "",
		parametersJson: JSON.stringify(tool.parameters ?? {}),
	}));

	const userId = await resolveUserId(token, USER_ID_LOOKUP_TIMEOUT_MS);
	const samplingParams = context.options?.samplingParams;
	const catalogMaxTokens = catalogMaxOutputTokens(modelUid);
	const accumulator = new ResponseAccumulator(context.stream, context.output);

	const send = async (toolDefs: typeof tools): Promise<void> => {
		const body = buildRequest(
			{
				token,
				modelUid,
				systemPrompt: initialSystem ? getSystemMessageText(initialSystem) : "",
				prompts: toPrompts(context.context, { provider: context.model.provider, id: modelUid }),
				tools: toolDefs,
				threadId: session.threadId,
				cascadeId: session.cascadeId,
				sessionUuid: session.sessionUuid,
				turnIndex: session.turnIndex,
				sessionTag: userId ? `${userId}:${session.name}` : undefined,
				maxTokens: Math.min(catalogMaxTokens ?? context.model.maxTokens ?? DEFAULT_MAX_TOKENS, CLI_MAX_OUTPUT_TOKENS),
				temperature: finiteNumber(samplingParams?.temperature) ?? context.options?.temperature,
				topP: finiteNumber(samplingParams?.topP),
				topK: finiteNumber(samplingParams?.topK),
			},
			buildClientMetadata(token),
		);

		const response = await postChatRequest(context, body, token);
		if (response.status < 200 || response.status >= 300) {
			const detail = await response.text().catch(() => "");
			const suffix = detail ? `: ${detail.slice(0, 300)}` : "";
			throw new Error(`Devin upstream HTTP ${response.status}${suffix}`);
		}

		await readFramePayloads(response, async (payload) => {
			const parsed = parseFrame(payload);
			await context.options?.onProviderStreamEvent?.(parsed, context.model);
			accumulator.apply(parsed);
		});
	};

	try {
		await send(tools);
	} catch (error) {
		if (!shouldRetryWithLeanTools(error, tools.length, accumulator.hasContent)) throw error;
		await send(tools.map((tool) => ({ ...tool, parametersJson: leanParametersJson(tool.parametersJson) })));
	}

	const stopReason = accumulator.finish();

	context.stream.push({ type: "done", reason: stopReason, message: context.output });
	context.stream.end();
}

export function streamDevin(
	model: Model<Api>,
	context: TranscriptContext,
	options?: SimpleStreamOptions,
): AssistantMessageEventStream {
	const stream = createAssistantMessageEventStream();
	const abortController = new AbortController();
	const forwardAbort = () => abortController.abort();
	options?.signal?.addEventListener("abort", forwardAbort, { once: true });

	const streamContext: StreamContext = {
		stream,
		output: {
			role: "assistant",
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "pending",
			timestamp: Date.now(),
			...(options?.reasoning ? { thinkingLevel: options.reasoning } : {}),
		},
		model,
		context,
		options,
		abortController,
	};

	void (async () => {
		try {
			await runStream(streamContext);
		} catch (error) {
			const aborted = abortController.signal.aborted;
			streamContext.output.stopReason = aborted ? "aborted" : "error";
			streamContext.output.errorMessage = error instanceof Error ? error.message : String(error);
			stream.push({ type: "error", reason: aborted ? "aborted" : "error", error: streamContext.output });
			stream.end();
		} finally {
			options?.signal?.removeEventListener("abort", forwardAbort);
		}
	})();

	return stream;
}
