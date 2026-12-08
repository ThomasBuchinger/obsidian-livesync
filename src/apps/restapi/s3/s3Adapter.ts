import http from "node:http";
import crypto from "node:crypto";
import {
    decodeContinuationToken,
    formatETag,
    LISTING_DEFAULT_MAX_KEYS,
    LISTING_MAX_KEYS_CAP,
    parseIfMatch,
    type GatewayFailureReason,
    type ListParams,
    type Listing,
    type VaultKey,
} from "./gatewayPolicy";
import { parseQueryParameters, verifySigV4Request } from "./signatureVerification";
import { binaryView } from "./binary";
import type { Gateway } from "./gateway";

/**
 * The S3 protocol adapter: XML documents, parameter decoding, routing, body
 * limits, and signature-verification dispatch onto the gateway. It holds no
 * policy — every semantic decision comes from the gateway's typed result or
 * from the wire rules, and the adapter maps them straight through.
 */

export interface S3AdapterDependencies {
    readonly gateway: Gateway;
    /** The configured bucket identifier; the adapter exists only for this bucket. */
    readonly bucket: string;
    /** The Signature Version 4 access key of the frontend credential pair. */
    readonly username: string;
    /** The Signature Version 4 secret key of the frontend credential pair. Never logged. */
    readonly password: string;
    /** The request body cap, in bytes. */
    readonly maxBodySize: number;
    log(message: string, error?: unknown): void;
}

export interface S3RequestHandler {
    handle(request: http.IncomingMessage, response: http.ServerResponse): Promise<void>;
}

export function createS3Adapter(dependencies: S3AdapterDependencies): S3RequestHandler {
    return {
        handle: (request, response) => handleRequest(dependencies, request, response),
    };
}

const S3_XMLNS = "http://s3.amazonaws.com/doc/2006-03-01/";
const CONTENT_TYPE_OCTET_STREAM = "application/octet-stream";
const CONTENT_TYPE_XML = "application/xml; charset=utf-8";
const STORAGE_CLASS = "STANDARD";
/** The payload-hash header values which announce a streaming (chunked) upload. */
const STREAMING_PAYLOAD_MARKER = "STREAMING";
const AWS_CHUNKED_ENCODING = "aws-chunked";
/** The listing query parameters ListObjectsV2 admits; anything else is unsupported. */
const LISTING_QUERY_PARAMETERS = new Set(["list-type", "prefix", "delimiter", "max-keys", "continuation-token", "start-after", "marker", "encoding-type"]);
/** The admitted object operations. */
const OBJECT_METHODS = new Set(["PUT", "GET", "HEAD", "DELETE"]);
/** The condition headers which are never admitted; If-Match on PutObject is the only condition. */
const REFUSED_CONDITION_HEADERS = ["if-none-match", "if-modified-since", "if-unmodified-since", "if-range"] as const;
/** A 64-character hexadecimal payload hash. */
const LITERAL_HASH_PATTERN = /^[0-9a-fA-F]{64}$/u;

/** The per-reason status and error code of the gateway's failure taxonomy. */
const FAILURE_RESPONSES: Record<GatewayFailureReason, { readonly status: number; readonly code: string; readonly defaultMessage: string }> = {
    "bucket-mismatch": { status: 404, code: "NoSuchBucket", defaultMessage: "The requested bucket does not exist." },
    "invalid-key": { status: 400, code: "InvalidArgument", defaultMessage: "The object key is not valid." },
    "not-found": { status: 404, code: "NoSuchKey", defaultMessage: "The specified key does not exist." },
    "precondition-failed": { status: 412, code: "PreconditionFailed", defaultMessage: "The precondition specified in the request failed." },
    conflict: { status: 409, code: "Conflict", defaultMessage: "The write was rejected by the racing-write checks." },
    "replication-failed": { status: 502, code: "BadGateway", defaultMessage: "The synchronisation with the central remote did not complete; retry the operation." },
    "internal-error": { status: 500, code: "InternalError", defaultMessage: "An internal error occurred; retry the operation." },
    "device-not-accepted": { status: 503, code: "ServiceUnavailable", defaultMessage: "The remote does not accept this device." },
};

interface ResponseContext {
    readonly request: http.IncomingMessage;
    readonly response: http.ServerResponse;
    readonly requestId: string;
}

interface ParsedRequest {
    readonly method: string;
    /** The raw, still percent-encoded origin-form path. */
    readonly rawPath: string;
    readonly query: Record<string, string | string[] | null>;
    /** All received header names, lower-cased. */
    readonly headers: Record<string, string>;
}

interface RouteDecision {
    readonly kind: "bucket-root" | "object";
    /** The decoded bucket identifier of the first path segment. */
    readonly bucket: string;
    /** The raw, still percent-encoded object key, or undefined at the bucket root. */
    readonly rawKey: string | undefined;
}

type Admission =
    | { readonly ok: true; readonly listing?: ListParams }
    | { readonly ok: false; readonly status: number; readonly code: string; readonly message: string };

type ListParamsParse =
    | { readonly ok: true; readonly value: ListParams }
    | { readonly ok: false; readonly status: number; readonly code: string; readonly message: string };

async function handleRequest(dependencies: S3AdapterDependencies, request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    const context: ResponseContext = { request, response, requestId: crypto.randomBytes(16).toString("hex") };
    response.setHeader("x-amz-request-id", context.requestId);

    const parsed = parseRequestTarget(request);
    if (parsed === undefined) {
        writeError(context, "/", 400, "InvalidArgument", "The request target is not a valid origin-form path.");
        return;
    }

    // Checksum-chunked uploads of any form are refused before verification:
    // verifying them would require per-chunk signature verification.
    if (isChunkedUpload(parsed.headers)) {
        writeError(
            context,
            parsed.rawPath,
            501,
            "NotImplemented",
            "Checksum-chunked uploads (aws-chunked streaming payloads, with or without trailers) are not supported. Send the body with a signed literal hash or UNSIGNED-PAYLOAD."
        );
        return;
    }

    // The body cap rejects oversized requests before the body is read.
    const contentLengthHeader = request.headers["content-length"];
    if (contentLengthHeader !== undefined) {
        const trimmed = Array.isArray(contentLengthHeader) ? contentLengthHeader[0] : contentLengthHeader;
        const contentLength = Number.parseInt(trimmed, 10);
        if (Number.isNaN(contentLength) || contentLength < 0 || `${contentLength}` !== trimmed.trim()) {
            writeError(context, parsed.rawPath, 400, "InvalidArgument", "The request carries a malformed Content-Length header.");
            return;
        }
        if (contentLength > dependencies.maxBodySize) {
            writeError(context, parsed.rawPath, 400, "EntityTooLarge", `The request body exceeds the configured maximum of ${dependencies.maxBodySize} bytes.`);
            return;
        }
    }

    // Routing: path-style addressing; the bucket is the first path segment.
    // The service root admits nothing: listing buckets is unsupported.
    if (parsed.rawPath === "/") {
        writeError(context, "/", 501, "NotImplemented", "Listing buckets is not supported; the endpoint serves one configured bucket.");
        return;
    }
    const route = routeRequest(parsed);

    // The HEAD bucket-root existence shim answers before body reading and
    // verification, so that tools whose initial probe expects it succeed.
    if (route.kind === "bucket-root" && parsed.method === "HEAD") {
        if (route.bucket !== dependencies.bucket) {
            writeError(context, parsed.rawPath, 404, "NoSuchBucket", "The requested bucket does not exist.");
        } else {
            response.statusCode = 200;
            response.end();
        }
        return;
    }

    // Feature admission: unsupported operations, subresources, condition
    // headers, and listing syntaxes answer 501 (or 405 for the legacy
    // listing); nothing is silently ignored.
    const admission = admitRequest(parsed, route);
    if (!admission.ok) {
        writeError(context, parsed.rawPath, admission.status, admission.code, admission.message);
        return;
    }

    // The body is read before verification, because the payload hash signs it.
    const body = await readBodyCapped(request, dependencies.maxBodySize);
    if (body === undefined) {
        writeError(context, parsed.rawPath, 400, "EntityTooLarge", `The request body exceeds the configured maximum of ${dependencies.maxBodySize} bytes.`);
        return;
    }

    // A signed literal payload hash must match the received body; the
    // UNSIGNED-PAYLOAD mode carries no hash to check.
    const contentSha256 = parsed.headers["x-amz-content-sha256"];
    if (contentSha256 !== undefined && LITERAL_HASH_PATTERN.test(contentSha256.trim())) {
        const actualHash = crypto.createHash("sha256").update(binaryView(body)).digest("hex");
        if (actualHash !== contentSha256.trim().toLowerCase()) {
            writeError(context, parsed.rawPath, 400, "InvalidArgument", "The x-amz-content-sha256 header does not match the received body.");
            return;
        }
    }

    // Signature Version 4 verification: rebuild, re-sign, compare.
    if (parsed.headers["authorization"] === undefined) {
        writeError(context, parsed.rawPath, 401, "AccessDenied", "The request is missing the Authorization header required by Signature Version 4.");
        return;
    }
    const verification = await verifySigV4Request(
        { method: parsed.method, path: parsed.rawPath, query: parsed.query, headers: parsed.headers, body },
        { accessKey: dependencies.username, secretKey: dependencies.password }
    );
    if (!verification.ok) {
        writeError(context, parsed.rawPath, 403, verification.code, verification.message);
        return;
    }

    await dispatch(context, dependencies, parsed, route, body, admission.listing);
}

function parseRequestTarget(request: http.IncomingMessage): ParsedRequest | undefined {
    const rawTarget = request.url ?? "/";
    const queryIndex = rawTarget.indexOf("?");
    const rawPath = queryIndex === -1 ? rawTarget : rawTarget.slice(0, queryIndex);
    const rawQuery = queryIndex === -1 ? "" : rawTarget.slice(queryIndex + 1);
    if (!rawPath.startsWith("/")) return undefined;

    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(request.headers)) {
        if (value === undefined) continue;
        headers[name.toLowerCase()] = Array.isArray(value) ? value.join(", ") : value;
    }
    return {
        method: request.method ?? "GET",
        rawPath,
        query: parseQueryParameters(rawQuery),
        headers,
    };
}

/**
 * Split the raw path into the bucket and the raw key, path-style: the bucket
 * is the first path segment. The key is kept in its raw, still percent-encoded
 * form; percent-decoding happens once, later, per the S3 specification.
 */
function routeRequest(parsed: ParsedRequest): RouteDecision {
    const segments = parsed.rawPath.slice(1).split("/");
    const bucket = decodeURIComponentSafe(segments[0] ?? "");
    const keySegments = segments.slice(1);
    const rawKey = keySegments.length === 0 ? undefined : keySegments.join("/");
    return { kind: rawKey === undefined ? "bucket-root" : "object", bucket, rawKey };
}

function decodeURIComponentSafe(value: string): string {
    try {
        return decodeURIComponent(value);
    } catch {
        return value;
    }
}

function isChunkedUpload(headers: Record<string, string>): boolean {
    const contentSha256 = headers["x-amz-content-sha256"];
    if (contentSha256 !== undefined && contentSha256.trim().toUpperCase().startsWith(STREAMING_PAYLOAD_MARKER)) return true;
    const contentEncoding = headers["content-encoding"];
    if (contentEncoding !== undefined && contentEncoding.trim().toLowerCase() === AWS_CHUNKED_ENCODING) return true;
    return headers["x-amz-trailer"] !== undefined;
}

/**
 * The feature admission checks. Unsupported operations, subresources,
 * condition headers, and listing syntaxes answer 501 (or 405 for the legacy
 * listing). These are wire decisions, never `GatewayResult`s.
 */
function admitRequest(parsed: ParsedRequest, route: RouteDecision): Admission {
    const { method } = parsed;
    const queryKeys = Object.keys(parsed.query);

    if (route.kind === "bucket-root") {
        if (method !== "GET") {
            return { ok: false, status: 501, code: "NotImplemented", message: `The ${method} operation on the bucket root is not supported.` };
        }
        const listType = firstQueryValue(parsed.query, "list-type");
        if (listType === undefined) {
            // The legacy plain listing answers 405; ListObjectsV2 requires list-type=2.
            return { ok: false, status: 405, code: "MethodNotAllowed", message: "The legacy ListObjects listing is not supported; use ListObjectsV2 with list-type=2." };
        }
        if (listType !== "2") {
            return { ok: false, status: 501, code: "NotImplemented", message: "Only ListObjectsV2 (list-type=2) is supported for listings." };
        }
        const unknown = queryKeys.filter((name) => !LISTING_QUERY_PARAMETERS.has(name));
        if (unknown.length > 0) {
            return { ok: false, status: 501, code: "NotImplemented", message: `The listing parameter '${unknown[0]}' is not supported.` };
        }
        const encodingType = firstQueryValue(parsed.query, "encoding-type");
        if (encodingType !== undefined && encodingType !== "url") {
            return { ok: false, status: 501, code: "NotImplemented", message: "Only encoding-type=url is supported." };
        }
        const listing = parseListParams(parsed.query);
        if (!listing.ok) return listing;
        return { ok: true, listing: listing.value };
    }

    // Object operations.
    if (!OBJECT_METHODS.has(method)) {
        return {
            ok: false,
            status: 501,
            code: "NotImplemented",
            message: `The ${method} operation is not supported; only PutObject, GetObject, HeadObject, DeleteObject, and ListObjectsV2 are admitted.`,
        };
    }
    if (queryKeys.length > 0) {
        return {
            ok: false,
            status: 501,
            code: "NotImplemented",
            message: `The object operation with parameter '${queryKeys[0]}' is not supported; subresources such as acl, tagging, versioning, and multipart uploads are not implemented.`,
        };
    }
    if (parsed.headers["range"] !== undefined) {
        return { ok: false, status: 501, code: "NotImplemented", message: "Range requests (partial reads) are not supported." };
    }
    for (const conditional of REFUSED_CONDITION_HEADERS) {
        if (parsed.headers[conditional] !== undefined) {
            return { ok: false, status: 501, code: "NotImplemented", message: `The condition header '${conditional}' is not supported; If-Match on PutObject is the only admitted condition.` };
        }
    }
    if (method !== "PUT" && parsed.headers["if-match"] !== undefined) {
        return { ok: false, status: 501, code: "NotImplemented", message: "If-Match is admitted only on PutObject." };
    }
    return { ok: true };
}

/** The ListObjectsV2 query parameters, with the wire-level validation of their values. */
function parseListParams(query: Record<string, string | string[] | null>): ListParamsParse {
    const maxKeysSource = firstQueryValue(query, "max-keys");
    let maxKeys: number | undefined;
    if (maxKeysSource !== undefined) {
        if (!/^\d+$/u.test(maxKeysSource)) {
            return { ok: false, status: 400, code: "InvalidArgument", message: `The max-keys parameter '${maxKeysSource}' is not a non-negative whole number.` };
        }
        maxKeys = Number.parseInt(maxKeysSource, 10);
    }
    const continuationToken = firstQueryValue(query, "continuation-token");
    if (continuationToken !== undefined && continuationToken !== "" && decodeContinuationToken(continuationToken) === undefined) {
        return { ok: false, status: 400, code: "InvalidArgument", message: "The continuation-token parameter is not a valid continuation token." };
    }
    // The legacy marker is accepted for compatibility, as the start-after position.
    const startAfter = firstQueryValue(query, "start-after") ?? firstQueryValue(query, "marker");
    const prefix = firstQueryValue(query, "prefix");
    const delimiter = firstQueryValue(query, "delimiter");
    return {
        ok: true,
        value: {
            ...(prefix === undefined ? {} : { prefix }),
            ...(delimiter === undefined ? {} : { delimiter }),
            ...(maxKeys === undefined ? {} : { maxKeys }),
            ...(startAfter === undefined ? {} : { startAfter }),
            ...(continuationToken === undefined || continuationToken === "" ? {} : { continuationToken }),
        },
    };
}

function firstQueryValue(query: Record<string, string | string[] | null>, name: string): string | undefined {
    const value = query[name];
    if (typeof value === "string") return value;
    if (Array.isArray(value)) return value[0];
    return undefined;
}

function readBodyCapped(request: http.IncomingMessage, maxBytes: number): Promise<Buffer | undefined> {
    return new Promise((resolve, reject) => {
        const chunks: Uint8Array[] = [];
        let total = 0;
        let settled = false;
        const finish = (outcome: Buffer | undefined) => {
            if (settled) return;
            settled = true;
            cleanup();
            resolve(outcome);
        };
        const fail = (error: unknown) => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(error instanceof Error ? error : new Error(String(error)));
        };
        const cleanup = () => {
            request.off("data", onData);
            request.off("end", onEnd);
            request.off("error", onError);
            request.off("aborted", onAborted);
        };
        const onData = (chunk: Buffer) => {
            total += chunk.length;
            if (total > maxBytes) {
                // Stop reading the oversized body at once and answer 400.
                request.pause();
                finish(undefined);
                return;
            }
            chunks.push(binaryView(chunk));
        };
        const onEnd = () => finish(Buffer.concat(chunks));
        const onError = (error: unknown) => fail(error);
        const onAborted = () => fail(new Error("The request was aborted before the body was fully received."));
        request.on("data", onData);
        request.on("end", onEnd);
        request.on("error", onError);
        request.on("aborted", onAborted);
    });
}

async function dispatch(
    context: ResponseContext,
    dependencies: S3AdapterDependencies,
    parsed: ParsedRequest,
    route: RouteDecision,
    body: Buffer,
    listing: ListParams | undefined
): Promise<void> {
    const { response } = context;
    const { method } = parsed;
    const gateway = dependencies.gateway;

    if (route.kind === "bucket-root") {
        const result = await gateway.listObjects(route.bucket, listing ?? {});
        if (!result.ok) {
            writeGatewayFailure(context, result, method, parsed.rawPath);
            return;
        }
        writeListBucketResult(context, dependencies.bucket, result.value, listing ?? {}, parsed.query);
        return;
    }

    // The raw key is percent-decoded once, per the S3 specification; a
    // malformed escape is a malformed request, answered as an invalid key.
    let key: VaultKey;
    try {
        key = decodeURIComponent(route.rawKey ?? "");
    } catch {
        writeGatewayFailure(context, { ok: false, reason: "invalid-key", detail: "The object key carries a malformed percent-escape." }, method, parsed.rawPath);
        return;
    }

    if (method === "PUT") {
        const ifMatch = parseIfMatch(parsed.headers["if-match"]);
        const result = await gateway.putObject(route.bucket, key, body, ifMatch === undefined ? {} : { ifMatch });
        if (!result.ok) {
            writeGatewayFailure(context, result, method, parsed.rawPath);
            return;
        }
        response.statusCode = 200;
        response.setHeader("ETag", result.value.etag);
        response.setHeader("Content-Length", "0");
        response.end();
        return;
    }
    if (method === "GET") {
        const result = await gateway.getObject(route.bucket, key);
        if (!result.ok) {
            writeGatewayFailure(context, result, method, parsed.rawPath);
            return;
        }
        writeObjectResponse(context, result.value, result.value.body);
        return;
    }
    if (method === "HEAD") {
        const result = await gateway.headObject(route.bucket, key);
        if (!result.ok) {
            writeGatewayFailure(context, result, method, parsed.rawPath);
            return;
        }
        writeObjectResponse(context, result.value, undefined);
        return;
    }
    const result = await gateway.deleteObject(route.bucket, key);
    if (!result.ok) {
        writeGatewayFailure(context, result, method, parsed.rawPath);
        return;
    }
    // DeleteObject is idempotent: 204 whether or not a tombstone was created.
    response.statusCode = 204;
    response.end();
}

interface GatewayFailure {
    readonly ok: false;
    readonly reason: GatewayFailureReason;
    readonly detail?: string;
}

/**
 * Map a gateway failure onto the standard S3 error response. The `invalid-key`
 * reason is method-dependent: 400 on write, 404 on read, and 204 on delete.
 */
function writeGatewayFailure(context: ResponseContext, failure: GatewayFailure, method: string, resource: string): void {
    if (failure.reason === "invalid-key") {
        if (method === "DELETE") {
            // An invalid key on delete is an idempotent no-op.
            context.response.statusCode = 204;
            context.response.end();
            return;
        }
        const status = method === "PUT" ? 400 : 404;
        const code = method === "PUT" ? "InvalidArgument" : "NoSuchKey";
        writeError(context, resource, status, code, failure.detail ?? FAILURE_RESPONSES["invalid-key"].defaultMessage);
        return;
    }
    const mapped = FAILURE_RESPONSES[failure.reason];
    writeError(context, resource, mapped.status, mapped.code, failure.detail ?? mapped.defaultMessage);
}

function writeError(context: ResponseContext, resource: string, status: number, code: string, message: string): void {
    const { request, response, requestId } = context;
    if (request.method === "HEAD") {
        // HEAD responses carry no body.
        response.statusCode = status;
        response.end();
        return;
    }
    const document = errorXmlDocument(code, message, resource, requestId);
    response.statusCode = status;
    response.setHeader("content-type", CONTENT_TYPE_XML);
    response.setHeader("content-length", `${Buffer.byteLength(document, "utf-8")}`);
    response.end(document, () => {
        // A rejected request whose body was not read must not leave unread
        // bytes on a keep-alive connection.
        if (mayCarryUnreadBody(request)) {
            request.destroy();
        }
    });
}

function mayCarryUnreadBody(request: http.IncomingMessage): boolean {
    const method = request.method ?? "GET";
    if (method === "PUT" || method === "POST" || method === "PATCH") return true;
    const contentLength = request.headers["content-length"];
    const contentLengthValue = Array.isArray(contentLength) ? contentLength[0] : contentLength;
    if (contentLengthValue !== undefined && Number.parseInt(contentLengthValue, 10) > 0) return true;
    return request.headers["transfer-encoding"] !== undefined;
}

function writeObjectResponse(
    context: ResponseContext,
    object: { readonly revision: string; readonly size: number; readonly mtime: number },
    body: Buffer | undefined
): void {
    const { response } = context;
    response.statusCode = 200;
    response.setHeader("ETag", formatETag(object.revision));
    response.setHeader("Last-Modified", new Date(object.mtime).toUTCString());
    response.setHeader("Content-Type", CONTENT_TYPE_OCTET_STREAM);
    if (body === undefined) {
        response.setHeader("Content-Length", `${object.size}`);
        response.end();
    } else {
        response.setHeader("Content-Length", `${body.byteLength}`);
        response.end(body);
    }
}

function writeListBucketResult(
    context: ResponseContext,
    bucket: string,
    listing: Listing,
    params: ListParams,
    query: Record<string, string | string[] | null>
): void {
    const continuationTokenEcho = firstQueryValue(query, "continuation-token");
    const document = buildListBucketResult(bucket, listing, params, {
        maxKeysEcho: echoMaxKeys(query),
        encodingTypeUrl: firstQueryValue(query, "encoding-type") === "url",
        ...(continuationTokenEcho === undefined || continuationTokenEcho === "" ? {} : { continuationTokenEcho }),
    });
    const { response } = context;
    response.statusCode = 200;
    response.setHeader("content-type", CONTENT_TYPE_XML);
    response.setHeader("content-length", `${Buffer.byteLength(document, "utf-8")}`);
    response.end(document);
}

/** The MaxKeys element echoes the effective page size of the listing. */
function echoMaxKeys(query: Record<string, string | string[] | null>): number {
    const source = firstQueryValue(query, "max-keys");
    if (source === undefined) return LISTING_DEFAULT_MAX_KEYS;
    const parsed = Number.parseInt(source, 10);
    if (!Number.isFinite(parsed)) return LISTING_DEFAULT_MAX_KEYS;
    return Math.max(0, Math.min(parsed, LISTING_MAX_KEYS_CAP));
}

function buildListBucketResult(
    bucket: string,
    listing: Listing,
    params: ListParams,
    options: { readonly maxKeysEcho: number; readonly encodingTypeUrl: boolean; readonly continuationTokenEcho?: string }
): string {
    const encode = options.encodingTypeUrl ? (value: string) => encodeURIComponent(value) : (value: string) => value;
    const lines: string[] = [];
    lines.push(`<?xml version="1.0" encoding="UTF-8"?>`);
    lines.push(`<ListBucketResult xmlns="${S3_XMLNS}">`);
    lines.push(`<Name>${escapeXml(bucket)}</Name>`);
    lines.push(`<Prefix>${escapeXml(encode(params.prefix ?? ""))}</Prefix>`);
    if (params.startAfter !== undefined) {
        lines.push(`<StartAfter>${escapeXml(encode(params.startAfter))}</StartAfter>`);
    }
    lines.push(`<KeyCount>${listing.entries.length}</KeyCount>`);
    lines.push(`<MaxKeys>${options.maxKeysEcho}</MaxKeys>`);
    if (params.delimiter !== undefined) {
        lines.push(`<Delimiter>${escapeXml(encode(params.delimiter))}</Delimiter>`);
    }
    lines.push(`<IsTruncated>${listing.isTruncated ? "true" : "false"}</IsTruncated>`);
    for (const entry of listing.entries) {
        lines.push(
            `<Contents><Key>${escapeXml(encode(entry.key))}</Key><LastModified>${escapeXml(new Date(entry.mtime).toUTCString())}</LastModified>` +
                `<ETag>${escapeXml(formatETag(entry.revision))}</ETag><Size>${entry.size}</Size><StorageClass>${STORAGE_CLASS}</StorageClass></Contents>`
        );
    }
    for (const commonPrefix of listing.commonPrefixes) {
        lines.push(`<CommonPrefixes><Prefix>${escapeXml(encode(commonPrefix))}</Prefix></CommonPrefixes>`);
    }
    if (options.continuationTokenEcho !== undefined) {
        lines.push(`<ContinuationToken>${escapeXml(options.continuationTokenEcho)}</ContinuationToken>`);
    }
    if (listing.nextContinuationToken !== undefined) {
        lines.push(`<NextContinuationToken>${escapeXml(listing.nextContinuationToken)}</NextContinuationToken>`);
    }
    if (options.encodingTypeUrl) {
        lines.push(`<EncodingType>url</EncodingType>`);
    }
    lines.push(`</ListBucketResult>`);
    return lines.join("\n");
}

function errorXmlDocument(code: string, message: string, resource: string, requestId: string): string {
    return (
        `<?xml version="1.0" encoding="UTF-8"?>\n` +
        `<Error><Code>${escapeXml(code)}</Code><Message>${escapeXml(message)}</Message>` +
        `<Resource>${escapeXml(resource)}</Resource><RequestId>${escapeXml(requestId)}</RequestId></Error>`
    );
}

function escapeXml(value: string): string {
    return value
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&apos;");
}