import crypto from "node:crypto";
import { SignatureV4 } from "@smithy/signature-v4";
import { binaryView } from "./binary";

/**
 * Signature Version 4 verification, composed as a small, pure function —
 * rebuild, re-sign, compare — because a signature-comparison bug is a security
 * bug. The adapter depends on the official signing library, which signs outgoing
 * requests only; verification is re-sign-and-compare: the received request is
 * rebuilt, re-signed with the configured frontend password, and the resulting
 * signature is compared against the received one in constant time. The access
 * key must equal the configured username, the signing region is taken from the
 * request's credential scope (any region is accepted), and requests whose
 * signing date is more than 15 minutes old are rejected.
 */

/** The signing service of this S3 endpoint. */
const SIGNING_SERVICE = "s3";
const CREDENTIAL_TERMINATOR = "aws4_request";
/** The maximum age or future-dating of a signing date. */
const MAX_SIGNING_SKEW_MS = 15 * 60 * 1000;

/** The stable failure codes of the verification, mapped to HTTP 403 by the adapter. */
export type SignatureVerificationFailureCode = "InvalidAccessKeyId" | "SignatureDoesNotMatch" | "AccessDenied" | "RequestTimeTooSkewed";

export type SignatureVerificationOutcome = { readonly ok: true } | { readonly ok: false; readonly code: SignatureVerificationFailureCode; readonly message: string };

/**
 * The received request, as the adapter hands it to the verifier. Header names
 * are lower-cased; the path is the raw, still percent-encoded request path; the
 * query is parsed with {@link parseQueryParameters}; the body is the fully read
 * request body.
 */
export interface ReceivedRequestForVerification {
    readonly method: string;
    readonly path: string;
    readonly query: Readonly<Record<string, string | string[] | null>>;
    readonly headers: Readonly<Record<string, string>>;
    readonly body: Buffer;
}

export interface SignatureVerificationSettings {
    readonly accessKey: string;
    readonly secretKey: string;
    /** The current time; injectable for tests. Defaults to the system clock. */
    readonly now?: Date;
    /** The maximum signing-date skew; injectable for tests. Defaults to 15 minutes. */
    readonly maxSkewMs?: number;
}

/**
 * Parse a raw query string into the query parameter bag of the signing library.
 * A parameter given without an equals sign carries a null value; a repeated
 * parameter carries an array of its values, where a valueless occurrence is
 * carried as an empty value. Percent-decoding is applied once, per the S3
 * specification; a malformed escape is kept as received, so the re-signed
 * canonical query will not match and the request is rejected.
 *
 * A wholly valueless parameter (a top-level null) is dropped from the signing
 * library's canonical query, so a request carrying one in an admitted
 * operation cannot be re-signed and is rejected with SignatureDoesNotMatch;
 * the admitted operations' parameters always carry values in practice.
 */
export function parseQueryParameters(rawQuery: string): Record<string, string | string[] | null> {
    const query: Record<string, string | string[] | null> = {};
    for (const segment of rawQuery.split("&")) {
        if (segment === "") continue;
        const separator = segment.indexOf("=");
        const rawName = separator === -1 ? segment : segment.slice(0, separator);
        const rawValue = separator === -1 ? null : segment.slice(separator + 1);
        const name = decodeQueryComponent(rawName);
        const value = rawValue === null ? null : decodeQueryComponent(rawValue);
        const existing = query[name];
        if (existing === undefined) {
            query[name] = value;
        } else if (Array.isArray(existing)) {
            // A valueless occurrence inside a repeated parameter is carried as
            // an empty value: the signing library canonicalises it as `name=`,
            // which is the AWS canonical form of a valueless parameter.
            existing.push(value ?? "");
        } else {
            query[name] = [existing ?? "", value ?? ""];
        }
    }
    return query;
}

function decodeQueryComponent(component: string): string {
    try {
        return decodeURIComponent(component);
    } catch {
        return component;
    }
}

/**
 * A SHA-256 hash constructor over the Node crypto module, matching the signing
 * library's hash constructor shape: a plain hash when constructed without a
 * secret, and an HMAC when constructed with one.
 */
class NodeSha256 {
    private readonly hash: crypto.Hash | crypto.Hmac;

    constructor(secret?: string | ArrayBuffer | ArrayBufferView) {
        this.hash = secret === undefined ? crypto.createHash("sha256") : crypto.createHmac("sha256", secret as crypto.BinaryLike);
    }

    update(data: string | ArrayBuffer | ArrayBufferView): void {
        this.hash.update(data as crypto.BinaryLike);
    }

    async digest(): Promise<Uint8Array> {
        return new Uint8Array(this.hash.digest());
    }
}

const AUTHORIZATION_PATTERN = /^AWS4-HMAC-SHA256\s+Credential=(?<credential>[^\s,]+)\s*,\s*SignedHeaders=(?<signedHeaders>[^\s,]+)\s*,\s*Signature=(?<signature>[0-9a-fA-F]+)\s*$/u;
const AMZ_DATE_PATTERN = /^\d{8}T\d{6}Z$/u;

interface ParsedAuthorization {
    readonly credential: string;
    readonly signedHeaders: string;
    readonly signature: string;
}

function parseAuthorizationHeader(header: string): ParsedAuthorization | undefined {
    const match = AUTHORIZATION_PATTERN.exec(header.trim());
    if (match?.groups === undefined) return undefined;
    return {
        credential: match.groups["credential"],
        signedHeaders: match.groups["signedHeaders"],
        signature: match.groups["signature"],
    };
}

interface ParsedCredentialScope {
    readonly accessKey: string;
    readonly scopeDate: string;
    readonly region: string;
    readonly service: string;
}

function parseCredentialScope(credential: string): ParsedCredentialScope | undefined {
    // The credential is the access key followed by the four scope segments:
    // `<accessKey>/<date>/<region>/<service>/aws4_request`.
    const parts = credential.split("/");
    if (parts.length !== 5) return undefined;
    const [accessKey, scopeDate, region, service, terminator] = parts;
    if (terminator !== CREDENTIAL_TERMINATOR) return undefined;
    if (accessKey === "" || scopeDate === "" || region === "" || service === "") return undefined;
    return { accessKey, scopeDate, region, service };
}

/** Parse a strict `YYYYMMDD'T'HHMMSS'Z'` signing date, rejecting dates which do not re-serialise to themselves. */
function parseAmzDate(value: string): Date | undefined {
    if (!AMZ_DATE_PATTERN.test(value)) return undefined;
    const parsed = new Date(
        Date.UTC(
            Number(value.slice(0, 4)),
            Number(value.slice(4, 6)) - 1,
            Number(value.slice(6, 8)),
            Number(value.slice(9, 11)),
            Number(value.slice(11, 13)),
            Number(value.slice(13, 15))
        )
    );
    if (Number.isNaN(parsed.getTime())) return undefined;
    if (formatAmzDate(parsed) !== value) return undefined;
    return parsed;
}

function formatAmzDate(date: Date): string {
    const pad = (value: number) => `${value}`.padStart(2, "0");
    return `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}T${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
}

/** Compare two signatures in constant time. */
function signaturesEqual(left: string, right: string): boolean {
    const leftBuffer = Buffer.from(left.toLowerCase(), "utf-8");
    const rightBuffer = Buffer.from(right.toLowerCase(), "utf-8");
    if (leftBuffer.length !== rightBuffer.length) return false;
    return crypto.timingSafeEqual(binaryView(leftBuffer), binaryView(rightBuffer));
}

function denied(message: string): SignatureVerificationOutcome {
    return { ok: false, code: "AccessDenied", message };
}

/**
 * Verify the Signature Version 4 authentication of one received request against
 * the configured frontend credential pair. The function is pure: it depends
 * only on its arguments, with the clock injectable through the settings.
 */
export async function verifySigV4Request(request: ReceivedRequestForVerification, settings: SignatureVerificationSettings): Promise<SignatureVerificationOutcome> {
    const authorization = request.headers["authorization"];
    if (authorization === undefined) {
        return denied("The request carries no Signature Version 4 Authorization header.");
    }
    const parsedAuthorization = parseAuthorizationHeader(authorization);
    if (parsedAuthorization === undefined) {
        return denied("The Authorization header is not a well-formed Signature Version 4 header.");
    }

    const credentialScope = parseCredentialScope(parsedAuthorization.credential);
    if (credentialScope === undefined) {
        return denied("The credential scope is not a well-formed four-part scope.");
    }
    if (credentialScope.service !== SIGNING_SERVICE) {
        return denied(`The request is signed for the service '${credentialScope.service}', not '${SIGNING_SERVICE}'.`);
    }
    if (credentialScope.accessKey !== settings.accessKey) {
        return { ok: false, code: "InvalidAccessKeyId", message: "The access key of the credential scope does not match the configured frontend username." };
    }

    const signedHeaders = parsedAuthorization.signedHeaders
        .split(";")
        .map((name) => name.trim().toLowerCase())
        .filter((name) => name !== "");
    if (signedHeaders.length === 0) {
        return denied("The SignedHeaders list is empty.");
    }
    if (!signedHeaders.includes("host")) {
        return denied("The SignedHeaders list does not include 'host'.");
    }
    // Date-only signing cannot be reproduced by re-signing: the signing library
    // strips the Date header and always signs x-amz-date. Such requests are
    // rejected with a clear reason rather than half-supported.
    if (!signedHeaders.includes("x-amz-date")) {
        return denied("This endpoint accepts only requests signed with the x-amz-date header; date-only signing is not supported.");
    }

    const amzDate = request.headers["x-amz-date"];
    if (amzDate === undefined) {
        return denied("The request carries no x-amz-date header although its SignedHeaders list includes it.");
    }
    const signingDate = parseAmzDate(amzDate);
    if (signingDate === undefined) {
        return denied("The x-amz-date header is not a well-formed ISO 8601 basic-format date.");
    }
    if (formatAmzDate(signingDate).slice(0, 8) !== credentialScope.scopeDate) {
        return denied("The date of the credential scope does not match the x-amz-date header.");
    }
    const now = settings.now ?? new Date();
    const maxSkewMs = settings.maxSkewMs ?? MAX_SIGNING_SKEW_MS;
    if (Math.abs(now.getTime() - signingDate.getTime()) > maxSkewMs) {
        return {
            ok: false,
            code: "RequestTimeTooSkewed",
            message: `The signing date of the request is more than ${Math.round(maxSkewMs / 60000)} minutes away from the current time.`,
        };
    }

    // Rebuild the request from exactly the headers the client signed, so that
    // the re-signed canonical request matches the client's canonical request.
    const rebuiltHeaders: Record<string, string> = {};
    for (const name of signedHeaders) {
        const value = request.headers[name];
        if (value === undefined) {
            return { ok: false, code: "SignatureDoesNotMatch", message: `A signed header ('${name}') is missing from the received request.` };
        }
        rebuiltHeaders[name] = value;
    }
    // The payload-hash header carries the client's payload hash into the
    // re-signing even when the client did not sign it; it is then excluded
    // from the canonical headers, exactly as in the client's request.
    const contentSha256 = request.headers["x-amz-content-sha256"];
    const contentSha256Unsigned = contentSha256 !== undefined && !signedHeaders.includes("x-amz-content-sha256");
    if (contentSha256Unsigned) {
        rebuiltHeaders["x-amz-content-sha256"] = contentSha256;
    }

    const signer = new SignatureV4({
        credentials: { accessKeyId: settings.accessKey, secretAccessKey: settings.secretKey },
        region: credentialScope.region,
        service: SIGNING_SERVICE,
        sha256: NodeSha256,
        // S3 signs the path as received, and the payload-hash header is handled
        // explicitly above, never injected by the signer.
        uriEscapePath: false,
        applyChecksum: false,
    });
    // The public `sign` entry point dispatches to the request-signing path for
    // HttpRequest-shaped messages: `signRequest` itself is private.
    const signed = await signer.sign(
        {
            method: request.method,
            protocol: "https",
            hostname: request.headers["host"] ?? "localhost",
            path: request.path,
            query: { ...request.query },
            headers: rebuiltHeaders,
            body: request.body,
        },
        {
            signingDate,
            // The client's own signed-header list is authoritative for the
            // canonical headers: headers which the signing library would
            // otherwise refuse to sign are still canonicalised when the client
            // signed them.
            signableHeaders: new Set<string>(signedHeaders),
            ...(contentSha256Unsigned ? { unsignableHeaders: new Set<string>(["x-amz-content-sha256"]) } : {}),
        }
    );

    const producedAuthorization = signed.headers["authorization"];
    if (producedAuthorization === undefined) {
        return { ok: false, code: "SignatureDoesNotMatch", message: "The re-signed request carries no Authorization header." };
    }
    const produced = parseAuthorizationHeader(producedAuthorization);
    if (produced === undefined) {
        return { ok: false, code: "SignatureDoesNotMatch", message: "The re-signed request carries a malformed Authorization header." };
    }
    const producedSignedHeaders = produced.signedHeaders
        .split(";")
        .map((name) => name.trim().toLowerCase())
        .filter((name) => name !== "");
    const clientSignedHeaders = [...signedHeaders].sort();
    const producedHeaders = [...producedSignedHeaders].sort();
    if (clientSignedHeaders.join(";") !== producedHeaders.join(";")) {
        return {
            ok: false,
            code: "SignatureDoesNotMatch",
            message: "The set of signed headers of the request does not match the headers the re-signing produces.",
        };
    }
    if (!signaturesEqual(produced.signature, parsedAuthorization.signature)) {
        return { ok: false, code: "SignatureDoesNotMatch", message: "The signature of the request does not match the re-signed signature." };
    }
    return { ok: true };
}
