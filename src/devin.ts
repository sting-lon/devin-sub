import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import { connect as http2Connect, constants as http2Constants, type ClientHttp2Session } from "node:http2";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";

export const PROVIDER_ID = "devin";
export const API_ID = "devin-subscription";

export const UPSTREAM_BASE = "https://server.codeium.com";
export const CHAT_URL = `${UPSTREAM_BASE}/exa.api_server_pb.ApiServerService/GetChatMessage`;
export const CATALOG_URL = `${UPSTREAM_BASE}/exa.api_server_pb.ApiServerService/GetCliModelConfigs`;

export const APP_BASE = "https://app.devin.ai";
export const API_BASE = "https://api.devin.ai";

export const DEFAULT_MAX_TOKENS = 128_000;
export const MAX_OUTPUT_TOKENS = 64_000;
export const CLI_MAX_OUTPUT_TOKENS = 128_000;

export const EXTENSION_DIR = join(
	process.env.USERPROFILE ?? process.env.HOME ?? tmpdir(),
	".pi",
	"agent",
	"extensions",
	"devin-sub",
);

export const CATALOG_CACHE_FILE = join(EXTENSION_DIR, "models-cache.json");
export const ACCOUNT_CACHE_FILE = join(EXTENSION_DIR, "account-cache.json");
export const CATALOG_TTL_MS = 6 * 60 * 60 * 1000;

export const WIRE_VARINT = 0;
export const WIRE_FIXED64 = 1;
export const WIRE_BYTES = 2;
const WIRE_FIXED32 = 5;
export { WIRE_FIXED32 };

export const CONNECT_GZIP_FLAG = 0x01;
export const CONNECT_END_STREAM_FLAG = 0x02;
const CONNECT_HEADER_LENGTH = 5;

export interface ProtoField {
	field: number;
	wire: number;
	value: bigint | number | Buffer;
	raw: Buffer;
}

export interface ConnectFrame {
	flag: number;
	payload: Buffer;
	rest: Buffer;
}

export interface ConnectTrailer {
	error?: { code?: string; message?: string };
}

interface VarintRead {
	value: bigint;
	next: number;
}

function encodeVarint(value: number | bigint): Buffer {
	let remaining = typeof value === "bigint" ? value : BigInt(Math.max(0, Math.trunc(value)));
	const bytes: number[] = [];
	do {
		let byte = Number(remaining & 0x7fn);
		remaining >>= 7n;
		if (remaining > 0n) byte |= 0x80;
		bytes.push(byte);
	} while (remaining > 0n);
	return Buffer.from(bytes);
}

function readVarint(buffer: Buffer, start: number): VarintRead {
	let value = 0n;
	let shift = 0n;
	let position = start;
	while (position < buffer.length) {
		const byte = buffer[position++];
		value |= BigInt(byte & 0x7f) << shift;
		shift += 7n;
		if ((byte & 0x80) === 0) break;
	}
	return { value, next: position };
}

function tag(field: number, wire: number): Buffer {
	return encodeVarint((field << 3) | wire);
}

export function pbVarint(field: number, value: number | bigint): Buffer {
	return Buffer.concat([tag(field, WIRE_VARINT), encodeVarint(value)]);
}

export function pbString(field: number, value: string): Buffer {
	const bytes = Buffer.from(value, "utf8");
	return Buffer.concat([tag(field, WIRE_BYTES), encodeVarint(bytes.length), bytes]);
}

export function pbBytes(field: number, value: Buffer): Buffer {
	return Buffer.concat([tag(field, WIRE_BYTES), encodeVarint(value.length), value]);
}

export function pbDouble(field: number, value: number): Buffer {
	const payload = Buffer.alloc(8);
	payload.writeDoubleLE(value, 0);
	return Buffer.concat([tag(field, WIRE_FIXED64), payload]);
}

export function* readFields(buffer: Buffer): Generator<ProtoField> {
	let position = 0;
	while (position < buffer.length) {
		const start = position;
		const key = readVarint(buffer, position);
		if (key.next === position) return;
		position = key.next;

		const field = Number(key.value >> 3n);
		const wire = Number(key.value & 7n);

		if (wire === WIRE_VARINT) {
			const read = readVarint(buffer, position);
			position = read.next;
			yield { field, wire, value: read.value, raw: buffer.subarray(start, position) };
			continue;
		}

		if (wire === WIRE_FIXED64) {
			position += 8;
			yield { field, wire, value: buffer.readDoubleLE(position - 8), raw: buffer.subarray(start, position) };
			continue;
		}

		if (wire === WIRE_BYTES) {
			const length = readVarint(buffer, position);
			position = length.next;
			const value = buffer.subarray(position, position + Number(length.value));
			position += Number(length.value);
			yield { field, wire, value, raw: buffer.subarray(start, position) };
			continue;
		}

		if (wire === WIRE_FIXED32) {
			const value = buffer.readFloatLE(position);
			position += 4;
			yield { field, wire, value, raw: buffer.subarray(start, position) };
			continue;
		}

		return;
	}
}

export function readConnectFrame(buffer: Buffer): ConnectFrame | undefined {
	if (buffer.length < CONNECT_HEADER_LENGTH) return undefined;
	const flag = buffer[0];
	const length = buffer.readUInt32BE(1);
	const frameEnd = CONNECT_HEADER_LENGTH + length;
	if (buffer.length < frameEnd) return undefined;
	return {
		flag,
		payload: buffer.subarray(CONNECT_HEADER_LENGTH, frameEnd),
		rest: buffer.subarray(frameEnd),
	};
}

export function wrapConnectFrame(body: Buffer): Buffer {
	const payload = gzipSync(body);
	const header = Buffer.alloc(CONNECT_HEADER_LENGTH);
	header[0] = CONNECT_GZIP_FLAG;
	header.writeUInt32BE(payload.length, 1);
	return Buffer.concat([header, payload]);
}

export function parseConnectTrailer(payload: Buffer): ConnectTrailer | undefined {
	try {
		return JSON.parse(payload.toString("utf8")) as ConnectTrailer;
	} catch {
		return undefined;
	}
}

export const TOKEN_PREFIX = "devin-session-token$";

const CLIENT_NAME = "devin-cli";
const CLIENT_PRODUCT = "chisel";
const CLIENT_VERSION = "3000.17.20";
const CLIENT_LOCALE = "en";
const FINGERPRINT_HEX_LENGTH = 732;
const CLIENT_CAPABILITIES = Buffer.from([3, 4, 6, 7, 8]);

const MetadataField = {
	name: 1,
	version: 2,
	token: 3,
	locale: 4,
	os: 5,
	buildVersion: 7,
	product: 12,
	productAlias: 28,
	capabilities: 30,
	fingerprint: 31,
} as const;

function fingerprint(): string {
	return randomBytes(FINGERPRINT_HEX_LENGTH / 2).toString("hex");
}

export function normalizeToken(token: string): string {
	const trimmed = token.trim();
	return trimmed.startsWith(TOKEN_PREFIX) ? trimmed : `${TOKEN_PREFIX}${trimmed}`;
}

export function stripTrailingSlashes(url: string): string {
	let end = url.length;
	while (end > 0 && url[end - 1] === "/") end -= 1;
	return url.slice(0, end);
}

export function sentryTrace(): string {
	const trace = createHash("sha256").update(randomUUID()).digest("hex");
	return `${trace.slice(0, 32)}-${trace.slice(32, 48)}-0`;
}

export function basicAuthorization(token: string): string {
	return `Basic ${token}-${token}`;
}

export function buildClientMetadata(token: string, options: { capabilities?: boolean } = {}): Buffer {
	return Buffer.concat([
		pbString(MetadataField.name, CLIENT_NAME),
		pbString(MetadataField.version, CLIENT_VERSION),
		pbString(MetadataField.token, token),
		pbString(MetadataField.locale, CLIENT_LOCALE),
		pbString(MetadataField.os, process.platform === "win32" ? "windows" : process.platform),
		pbString(MetadataField.buildVersion, CLIENT_VERSION),
		pbString(MetadataField.product, CLIENT_PRODUCT),
		pbString(MetadataField.productAlias, CLIENT_PRODUCT),
		options.capabilities ? pbBytes(MetadataField.capabilities, CLIENT_CAPABILITIES) : Buffer.alloc(0),
		pbString(MetadataField.fingerprint, fingerprint()),
	]);
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function stableUuid(seed: string): string {
	const hash = createHash("sha256").update(seed).digest();
	hash[6] = (hash[6] & 0x0f) | 0x40;
	hash[8] = (hash[8] & 0x3f) | 0x80;
	const hex = hash.subarray(0, 16).toString("hex");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function asUuid(value: string, namespace: string): string {
	return UUID_PATTERN.test(value) ? value.toLowerCase() : stableUuid(`${namespace}:${value}`);
}

const NAME_ADJECTIVES = [
	"pumped", "circular", "shade", "brave", "calm", "clever", "cosmic", "crisp", "daring", "eager", "fancy", "fuzzy",
	"gentle", "glossy", "happy", "humble", "jolly", "keen", "lively", "lucky", "mellow", "mighty", "nimble", "noble",
	"plucky", "polite", "quick", "quiet", "rapid", "rustic", "shiny", "silent", "sleek", "snappy", "solid", "spicy",
	"steady", "sunny", "swift", "tidy", "vivid", "witty", "zesty", "amber", "bold", "breezy", "cheery", "dapper",
];
const NAME_NOUNS = [
	"marmot", "sphere", "dietician", "otter", "falcon", "badger", "comet", "lantern", "maple", "pebble", "harbor",
	"walrus", "panda", "beacon", "cactus", "dolphin", "ember", "fjord", "gecko", "heron", "island", "jaguar", "koala",
	"lemur", "meadow", "nebula", "orchid", "parrot", "quartz", "raven", "salmon", "tiger", "tundra", "urchin", "violet",
	"willow", "yak", "zephyr", "anchor", "bison", "canyon", "dune", "egret", "ferret", "glacier", "hamster", "iguana",
];

export function sessionName(seed: string): string {
	const hash = createHash("sha256").update(`name:${seed}`).digest();
	return `${NAME_ADJECTIVES[hash.readUInt16BE(0) % NAME_ADJECTIVES.length]}-${NAME_NOUNS[hash.readUInt16BE(2) % NAME_NOUNS.length]}`;
}

export interface UpstreamResponse {
	status: number;
	headers: Record<string, string>;
	body: AsyncIterable<Buffer>;
	buffer(): Promise<Buffer>;
	text(): Promise<string>;
}

export interface UpstreamRequestOptions {
	signal?: AbortSignal;
	fetch?: typeof fetch;
}

type Http2Entry = { session: ClientHttp2Session; active: number };
const http2Sessions = new Map<string, Http2Entry>();

function hasProxyEnv(): boolean {
	return Boolean(
		process.env.HTTPS_PROXY || process.env.https_proxy || process.env.ALL_PROXY || process.env.all_proxy,
	);
}

function http2Session(origin: string): Http2Entry {
	const existing = http2Sessions.get(origin);
	if (existing && !existing.session.closed && !existing.session.destroyed) return existing;
	const session = http2Connect(origin);
	const entry: Http2Entry = { session, active: 0 };
	const forget = () => {
		if (http2Sessions.get(origin) === entry) http2Sessions.delete(origin);
	};
	session.on("error", forget);
	session.on("close", forget);
	session.on("goaway", forget);
	session.setTimeout(5 * 60 * 1000, () => session.close());
	session.unref();
	http2Sessions.set(origin, entry);
	return entry;
}

async function collect(body: AsyncIterable<Buffer>): Promise<Buffer> {
	const chunks: Buffer[] = [];
	for await (const chunk of body) chunks.push(chunk);
	return Buffer.concat(chunks);
}

function finishResponse(
	status: number,
	headers: Record<string, string>,
	body: AsyncIterable<Buffer>,
): UpstreamResponse {
	const gzipped = (headers["content-encoding"] ?? "").includes("gzip");
	const buffer = async () => {
		const raw = await collect(body);
		return gzipped && raw.length > 0 ? gunzipSync(raw) : raw;
	};
	return { status, headers, body, buffer, text: async () => (await buffer()).toString("utf8") };
}

function http2Post(url: URL, headers: Array<[string, string]>, body: Buffer, signal?: AbortSignal): Promise<UpstreamResponse> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) return reject(signal.reason ?? new Error("aborted"));
		const entry = http2Session(url.origin);
		entry.active += 1;
		entry.session.ref();
		let released = false;
		const release = () => {
			if (released) return;
			released = true;
			entry.active -= 1;
			if (entry.active <= 0 && !entry.session.destroyed) entry.session.unref();
			signal?.removeEventListener("abort", onAbort);
		};

		const outgoing: Record<string, string> = {
			[http2Constants.HTTP2_HEADER_METHOD]: "POST",
			[http2Constants.HTTP2_HEADER_PATH]: `${url.pathname}${url.search}`,
			[http2Constants.HTTP2_HEADER_SCHEME]: "https",
			[http2Constants.HTTP2_HEADER_AUTHORITY]: url.host,
		};
		for (const [key, value] of headers) outgoing[key.toLowerCase()] = value;
		outgoing["content-length"] = String(body.length);

		const stream = entry.session.request(outgoing, { endStream: false });
		const onAbort = () => {
			stream.close(http2Constants.NGHTTP2_CANCEL);
			reject(signal?.reason ?? new Error("aborted"));
		};
		signal?.addEventListener("abort", onAbort, { once: true });
		stream.once("close", release);
		stream.once("error", (error) => {
			release();
			reject(error);
		});
		stream.once("response", (raw) => {
			const responseHeaders: Record<string, string> = {};
			for (const [key, value] of Object.entries(raw)) {
				if (key.startsWith(":") || value === undefined) continue;
				responseHeaders[key] = Array.isArray(value) ? value.join(", ") : String(value);
			}
			const iterable: AsyncIterable<Buffer> = {
				async *[Symbol.asyncIterator]() {
					try {
						for await (const chunk of stream) yield chunk as Buffer;
						if (signal?.aborted) throw signal.reason ?? new Error("aborted");
					} finally {
						release();
					}
				},
			};
			resolve(finishResponse(Number(raw[http2Constants.HTTP2_HEADER_STATUS] ?? 0), responseHeaders, iterable));
		});
		stream.end(body);
	});
}

async function fetchPost(
	url: URL,
	headers: Array<[string, string]>,
	body: Buffer,
	options: UpstreamRequestOptions,
): Promise<UpstreamResponse> {
	const doFetch = options.fetch ?? fetch;
	const response = await doFetch(url, {
		method: "POST",
		headers: Object.fromEntries(headers),
		body: new Uint8Array(body),
		signal: options.signal,
	});
	const responseHeaders: Record<string, string> = {};
	response.headers.forEach((value, key) => {
		responseHeaders[key] = value;
	});
	delete responseHeaders["content-encoding"];
	const iterable: AsyncIterable<Buffer> = {
		async *[Symbol.asyncIterator]() {
			const reader = response.body?.getReader();
			if (!reader) return;
			for (;;) {
				const { done, value } = await reader.read();
				if (done) return;
				yield Buffer.from(value);
			}
		},
	};
	return finishResponse(response.status, responseHeaders, iterable);
}

export async function upstreamPost(
	url: string,
	headers: Array<[string, string]>,
	body: Buffer,
	options: UpstreamRequestOptions = {},
): Promise<UpstreamResponse> {
	const target = new URL(url);
	if (options.fetch || hasProxyEnv() || target.protocol !== "https:") return fetchPost(target, headers, body, options);
	try {
		return await http2Post(target, headers, body, options.signal);
	} catch (error) {
		if (options.signal?.aborted) throw error;
		return fetchPost(target, headers, body, options);
	}
}

interface AccountCache {
	[tokenHash: string]: { userId: string; fetchedAt: number };
}

const ACCOUNT_RETRY_MS = 10 * 60 * 1000;
const accountMemory = new Map<string, string>();
const accountFailures = new Map<string, number>();
const accountInFlight = new Map<string, Promise<string | undefined>>();

function tokenHash(token: string): string {
	return createHash("sha256").update(token).digest("hex").slice(0, 32);
}

function readAccountCache(): AccountCache {
	try {
		return existsSync(ACCOUNT_CACHE_FILE) ? (JSON.parse(readFileSync(ACCOUNT_CACHE_FILE, "utf8")) as AccountCache) : {};
	} catch {
		return {};
	}
}

function writeAccountCache(cache: AccountCache): void {
	try {
		if (!existsSync(EXTENSION_DIR)) mkdirSync(EXTENSION_DIR, { recursive: true });
		writeFileSync(ACCOUNT_CACHE_FILE, JSON.stringify(cache));
	} catch {
		return;
	}
}

function getJson(url: string, headers: Record<string, string>, timeoutMs: number): Promise<unknown> {
	return new Promise((resolve, reject) => {
		const req = httpsRequest(url, { method: "GET", headers, timeout: timeoutMs }, (res) => {
			const chunks: Buffer[] = [];
			res.on("data", (chunk: Buffer) => chunks.push(chunk));
			res.on("end", () => {
				try {
					let raw = Buffer.concat(chunks);
					if ((res.headers["content-encoding"] ?? "").includes("gzip")) raw = gunzipSync(raw);
					if ((res.statusCode ?? 0) >= 400) return reject(new Error(`HTTP ${res.statusCode}`));
					resolve(JSON.parse(raw.toString("utf8")));
				} catch (error) {
					reject(error);
				}
			});
		});
		req.on("timeout", () => req.destroy(new Error("timeout")));
		req.on("error", reject);
		req.end();
	});
}

export async function resolveUserId(token: string, timeoutMs = 5000): Promise<string | undefined> {
	const key = tokenHash(token);
	const known = accountMemory.get(key) ?? readAccountCache()[key]?.userId;
	if (known) {
		accountMemory.set(key, known);
		return known;
	}
	const pending = accountInFlight.get(key);
	if (pending) return pending;
	const failedAt = accountFailures.get(key);
	if (failedAt !== undefined && Date.now() - failedAt < ACCOUNT_RETRY_MS) return undefined;
	const lookup = (async () => {
		try {
			const self = (await getJson(
				`${API_BASE}/v3/self`,
				{ authorization: `Bearer ${token}`, accept: "*/*", "accept-encoding": "gzip" },
				timeoutMs,
			)) as { user_id?: string };
			if (!self.user_id) {
				accountFailures.set(key, Date.now());
				return undefined;
			}
			accountFailures.delete(key);
			accountMemory.set(key, self.user_id);
			const cache = readAccountCache();
			cache[key] = { userId: self.user_id, fetchedAt: Date.now() };
			writeAccountCache(cache);
			return self.user_id;
		} catch {
			accountFailures.set(key, Date.now());
			return undefined;
		} finally {
			accountInFlight.delete(key);
		}
	})();
	accountInFlight.set(key, lookup);
	return lookup;
}