import { pbBytes, pbDouble, pbString, pbVarint, readFields, WIRE_BYTES, WIRE_VARINT } from "./devin";

export const PROMPT_SOURCE_USER = 1;
export const PROMPT_SOURCE_ASSISTANT = 2;
export const PROMPT_SOURCE_TOOL = 4;

export interface DevinImage {
	data: string;
	mimeType: string;
}

export interface DevinToolCallPrompt {
	id: string;
	name: string;
	arguments: string;
}

export interface DevinPrompt {
	messageId: string;
	source: number;
	content: string;
	toolCalls?: DevinToolCallPrompt[];
	toolCallId?: string;
	cacheControl?: boolean;
	thinking?: string;
	signature?: string;
	signatureType?: string;
	images?: DevinImage[];
	modelUid?: string;
	injected?: boolean;
}

export interface DevinToolDefinition {
	name: string;
	description: string;
	parametersJson: string;
}

export interface ChatRequest {
	token: string;
	modelUid: string;
	systemPrompt: string;
	prompts: DevinPrompt[];
	tools: DevinToolDefinition[];
	threadId: string;
	cascadeId: string;
	sessionUuid: string;
	turnIndex: number;
	sessionTag?: string;
	maxTokens: number;
	temperature?: number;
	topP?: number;
	topK?: number;
}

const PromptField = {
	messageId: 1,
	source: 2,
	content: 3,
	toolCalls: 6,
	toolCallId: 7,
	cacheControl: 8,
	images: 10,
	thinking: 11,
	signature: 12,
	signatureType: 18,
	modelUid: 22,
} as const;

const CACHE_CONTROL_EPHEMERAL = pbVarint(1, 1);

const ToolCallPromptField = { id: 1, name: 2, arguments: 3 } as const;
const ImageField = { data: 1, mimeType: 2 } as const;

const RequestField = {
	metadata: 1,
	systemPrompt: 2,
	prompts: 3,
	flags: 7,
	sampling: 8,
	tools: 10,
	thread: 15,
	cascadeId: 16,
	enabled: 20,
	modelUid: 21,
	sessionUuid: 22,
	sessionTag: 28,
} as const;

const ToolDefinitionField = { name: 1, description: 2, parameters: 3 } as const;
const ThreadField = { sessionId: 1, turnIndex: 2, marker: 3, userTurnBoundary: 4 } as const;

const Sampling = { flag: 1, maxTokens: 2, reservedTokens: 3, temperature: 5, topK: 7, topP: 8 } as const;
const SAMPLING_DEFAULTS = { flag: 1, reservedTokens: 400, topK: 40, topP: 0.95, temperature: 1 } as const;

const SCHEMA_PATTERN_KEYWORD = "pattern";
const SCHEMA_LENGTH_KEYWORDS = ["minLength", "maxLength"] as const;

function sanitizeSchemaNode(node: unknown): unknown {
	if (Array.isArray(node)) return node.map(sanitizeSchemaNode);
	if (!node || typeof node !== "object") return node;
	const record = node as Record<string, unknown>;
	for (const [key, value] of Object.entries(record)) record[key] = sanitizeSchemaNode(value);
	if (record[SCHEMA_PATTERN_KEYWORD] !== undefined) {
		const hasLengthLimit = SCHEMA_LENGTH_KEYWORDS.some((key) => record[key] !== undefined);
		if (hasLengthLimit) for (const key of SCHEMA_LENGTH_KEYWORDS) delete record[key];
	}
	return record;
}

export function sanitizeParametersJson(json: string): string {
	if (!json) return json;
	try {
		return JSON.stringify(sanitizeSchemaNode(JSON.parse(json)));
	} catch {
		return json;
	}
}

const SCHEMA_KEEP_KEYWORDS = new Set([
	"type",
	"properties",
	"required",
	"items",
	"enum",
	"description",
	"additionalProperties",
	"anyOf",
	"oneOf",
	"allOf",
	"$ref",
	"definitions",
	"$defs",
]);

function leanSchemaNode(node: unknown): unknown {
	if (Array.isArray(node)) return node.map(leanSchemaNode);
	if (!node || typeof node !== "object") return node;
	const record = node as Record<string, unknown>;
	if (Array.isArray(record.required)) record.required = record.required.filter((v): v is string => typeof v === "string");
	if (record.properties && typeof record.properties === "object") {
		const properties: Record<string, unknown> = {};
		for (const [key, value] of Object.entries(record.properties as Record<string, unknown>)) {
			properties[key] = leanSchemaNode(value);
		}
		record.properties = properties;
	}
	for (const keyword of ["items", "anyOf", "oneOf", "allOf", "definitions", "$defs"]) {
		if (record[keyword] !== undefined) record[keyword] = leanSchemaNode(record[keyword]);
	}
	for (const keyword of Object.keys(record)) {
		if (!SCHEMA_KEEP_KEYWORDS.has(keyword)) delete record[keyword];
	}
	return record;
}

export function leanParametersJson(json: string): string {
	if (!json) return json;
	try {
		return JSON.stringify(leanSchemaNode(JSON.parse(json)));
	} catch {
		return json;
	}
}

const REQUEST_FLAG_VALUE = 5;
const REQUEST_ENABLED_VALUE = 1;
const THREAD_MARKER_VALUE = 4;
const USER_TURN_BOUNDARY_VALUE = 14;
const DEFAULT_IMAGE_MIME_TYPE = "image/png";
const DATA_URL_PREFIX = /^data:[^;]+;base64,/;
const WHITESPACE = /\s+/g;

export function encodePrompt(prompt: DevinPrompt): Buffer {
	const parts: Buffer[] = [
		pbString(PromptField.messageId, prompt.messageId),
		pbVarint(PromptField.source, prompt.source),
	];
	if (prompt.content) parts.push(pbString(PromptField.content, prompt.content));

	for (const call of prompt.toolCalls ?? []) {
		const encoded = Buffer.concat([
			call.id ? pbString(ToolCallPromptField.id, call.id) : Buffer.alloc(0),
			call.name ? pbString(ToolCallPromptField.name, call.name) : Buffer.alloc(0),
			call.arguments ? pbString(ToolCallPromptField.arguments, call.arguments) : Buffer.alloc(0),
		]);
		parts.push(pbBytes(PromptField.toolCalls, encoded));
	}

	if (prompt.toolCallId) parts.push(pbString(PromptField.toolCallId, prompt.toolCallId));
	if (prompt.cacheControl) parts.push(pbBytes(PromptField.cacheControl, CACHE_CONTROL_EPHEMERAL));

	for (const image of prompt.images ?? []) {
		const data = image.data.replace(DATA_URL_PREFIX, "").replace(WHITESPACE, "");
		if (!data) continue;
		const encoded = Buffer.concat([
			pbString(ImageField.data, data),
			pbString(ImageField.mimeType, image.mimeType || DEFAULT_IMAGE_MIME_TYPE),
		]);
		parts.push(pbBytes(PromptField.images, encoded));
	}

	if (prompt.thinking) parts.push(pbString(PromptField.thinking, prompt.thinking));
	if (prompt.signature) parts.push(pbString(PromptField.signature, prompt.signature));
	if (prompt.signatureType) parts.push(pbString(PromptField.signatureType, prompt.signatureType));
	if (prompt.modelUid) parts.push(pbString(PromptField.modelUid, prompt.modelUid));

	return Buffer.concat(parts);
}

export function buildRequest(request: ChatRequest, metadata: Buffer): Buffer {
	const parts: Buffer[] = [pbBytes(RequestField.metadata, metadata)];
	if (request.systemPrompt) parts.push(pbString(RequestField.systemPrompt, request.systemPrompt));
	for (const prompt of request.prompts) parts.push(pbBytes(RequestField.prompts, encodePrompt(prompt)));

	parts.push(
		pbVarint(RequestField.flags, REQUEST_FLAG_VALUE),
		pbBytes(
			RequestField.sampling,
			Buffer.concat([
				pbVarint(Sampling.flag, SAMPLING_DEFAULTS.flag),
				pbVarint(Sampling.maxTokens, request.maxTokens),
				pbVarint(Sampling.reservedTokens, SAMPLING_DEFAULTS.reservedTokens),
				pbDouble(Sampling.temperature, request.temperature ?? SAMPLING_DEFAULTS.temperature),
				pbVarint(Sampling.topK, request.topK ?? SAMPLING_DEFAULTS.topK),
				pbDouble(Sampling.topP, Math.fround(request.topP ?? SAMPLING_DEFAULTS.topP)),
			]),
		),
	);

	for (const tool of request.tools) {
		if (!tool.name) continue;
		const encoded = Buffer.concat([
			pbString(ToolDefinitionField.name, tool.name),
			tool.description ? pbString(ToolDefinitionField.description, tool.description) : Buffer.alloc(0),
			tool.parametersJson
				? pbBytes(ToolDefinitionField.parameters, Buffer.from(sanitizeParametersJson(tool.parametersJson), "utf8"))
				: Buffer.alloc(0),
		]);
		parts.push(pbBytes(RequestField.tools, encoded));
	}

	const thread: Buffer[] = [pbString(ThreadField.sessionId, request.threadId)];
	if (request.turnIndex > 0) thread.push(pbVarint(ThreadField.turnIndex, request.turnIndex));
	thread.push(pbVarint(ThreadField.marker, THREAD_MARKER_VALUE));
	if (request.prompts.at(-1)?.source === PROMPT_SOURCE_USER) {
		thread.push(pbVarint(ThreadField.userTurnBoundary, USER_TURN_BOUNDARY_VALUE));
	}

	parts.push(
		pbBytes(RequestField.thread, Buffer.concat(thread)),
		pbString(RequestField.cascadeId, request.cascadeId),
		pbVarint(RequestField.enabled, REQUEST_ENABLED_VALUE),
		pbString(RequestField.modelUid, request.modelUid),
		pbString(RequestField.sessionUuid, request.sessionUuid),
	);
	if (request.sessionTag) parts.push(pbString(RequestField.sessionTag, request.sessionTag));

	return Buffer.concat(parts);
}

export const ResponseField = {
	text: 3,
	stopReason: 5,
	toolCall: 6,
	usage: 7,
	thinking: 9,
	signature: 10,
	signatureType: 21,
} as const;

export const UsageField = {
	input: 2,
	output: 3,
	cacheWrite: 4,
	cacheRead: 5,
	responseModel: 9,
} as const;

export const ToolCallDeltaField = { id: 1, name: 2, arguments: 3 } as const;

export const UpstreamStopReason = {
	stop: 4,
	incomplete: 1,
	maxTokens: 3,
	toolCalls: 10,
	contentFilter: 11,
} as const;

export interface ToolCallDelta {
	id: string;
	name: string;
	arguments: string;
}

export interface FrameUsage {
	promptTokens: number;
	completionTokens: number;
	cachedTokens: number;
	cacheWriteTokens: number;
	responseModel?: string;
}

export interface ParsedFrame {
	text: string;
	thinking: string;
	stopReason?: number;
	toolCalls: ToolCallDelta[];
	usage: FrameUsage;
	signature?: string;
	signatureType?: string;
}

export function parseFrame(payload: Buffer): ParsedFrame {
	const texts: string[] = [];
	const thoughts: string[] = [];
	const toolCalls: ToolCallDelta[] = [];
	const usage: FrameUsage = { promptTokens: 0, completionTokens: 0, cachedTokens: 0, cacheWriteTokens: 0 };
	let stopReason: number | undefined;
	let signature: string | undefined;
	let signatureType: string | undefined;

	for (const field of readFields(payload)) {
		if (field.wire === WIRE_VARINT) {
			if (field.field === ResponseField.stopReason) stopReason = Number(field.value as bigint);
			continue;
		}
		if (field.wire !== WIRE_BYTES) continue;

		const bytes = field.value as Buffer;
		if (field.field === ResponseField.text) {
			texts.push(bytes.toString("utf8"));
		} else if (field.field === ResponseField.thinking) {
			thoughts.push(bytes.toString("utf8"));
		} else if (field.field === ResponseField.signature) {
			signature = bytes.toString("utf8");
		} else if (field.field === ResponseField.signatureType) {
			signatureType = bytes.toString("utf8");
		} else if (field.field === ResponseField.toolCall) {
			const delta: ToolCallDelta = { id: "", name: "", arguments: "" };
			for (const entry of readFields(bytes)) {
				if (entry.wire !== WIRE_BYTES) continue;
				const value = (entry.value as Buffer).toString("utf8");
				if (entry.field === ToolCallDeltaField.id) delta.id = value;
				else if (entry.field === ToolCallDeltaField.name) delta.name = value;
				else if (entry.field === ToolCallDeltaField.arguments) delta.arguments = value;
			}
			toolCalls.push(delta);
		} else if (field.field === ResponseField.usage) {
			for (const entry of readFields(bytes)) {
				if (entry.wire === WIRE_VARINT) {
					const value = Number(entry.value as bigint);
					if (entry.field === UsageField.input) usage.promptTokens += value;
					else if (entry.field === UsageField.output) usage.completionTokens = value;
					else if (entry.field === UsageField.cacheWrite) usage.cacheWriteTokens += value;
					else if (entry.field === UsageField.cacheRead) usage.cachedTokens = value;
				} else if (entry.wire === WIRE_BYTES && entry.field === UsageField.responseModel) {
					const modelName = (entry.value as Buffer).toString("utf8");
					if (modelName) usage.responseModel = modelName;
				}
			}
		}
	}

	return { text: texts.join(""), thinking: thoughts.join(""), stopReason, toolCalls, usage, signature, signatureType };
}
