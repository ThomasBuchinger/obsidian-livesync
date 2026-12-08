import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import { SignatureV4 } from "@smithy/signature-v4";
import { binaryView } from "./binary";
import { parseQueryParameters, verifySigV4Request, type ReceivedRequestForVerification } from "./signatureVerification";

/**
 * The signature verification tests sign with the official signing library —
 * the same library the verifier re-signs with — and verify the result. Every
 * accepted request must carry a signature the independent re-signing
 * reproduces; every tampered or misconfigured request must be rejected with
 * its stable failure code.
 */

const ACCESS_KEY = "restapi-s3-user";
const SECRET_KEY = "restapi-s3-secret";
const REGION = "us-east-1";
const HOST = "localhost:30012";
const SIGNING_DATE = new Date(Date.UTC(2026, 0, 15, 12, 0, 0));

/** The hash constructor of the signing library, over the Node crypto module. */
class TestSha256 {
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

interface ClientRequest {
    readonly method: string;
    readonly path: string;
    readonly query?: Record<string, string | string[]>;
    readonly headers: Record<string, string>;
    readonly body: Buffer;
}

interface SignOverrides {
    readonly accessKey?: string;
    readonly secretKey?: string;
    readonly region?: string;
    readonly service?: string;
    readonly signingDate?: Date;
    readonly signableHeaders?: Set<string>;
    readonly unsignableHeaders?: Set<string>;
}

/** Sign one client request with the official library, as an S3 client would. */
async function signRequest(client: ClientRequest, overrides: SignOverrides = {}): Promise<Record<string, string | undefined>> {
    const signer = new SignatureV4({
        credentials: { accessKeyId: overrides.accessKey ?? ACCESS_KEY, secretAccessKey: overrides.secretKey ?? SECRET_KEY },
        region: overrides.region ?? REGION,
        service: overrides.service ?? "s3",
        sha256: TestSha256,
        uriEscapePath: false,
        applyChecksum: false,
    });
    const signed = await signer.sign(
        {
            method: client.method,
            protocol: "https",
            hostname: HOST,
            path: client.path,
            query: client.query ?? {},
            headers: { host: HOST, ...client.headers },
            body: client.body,
        },
        {
            signingDate: overrides.signingDate ?? SIGNING_DATE,
            ...(overrides.signableHeaders === undefined ? {} : { signableHeaders: overrides.signableHeaders }),
            ...(overrides.unsignableHeaders === undefined ? {} : { unsignableHeaders: overrides.unsignableHeaders }),
        }
    );
    const headers: Record<string, string | undefined> = {};
    for (const [name, value] of Object.entries(signed.headers)) {
        headers[name.toLowerCase()] = value === undefined ? undefined : String(value);
    }
    return headers;
}

/** Serialize a query bag into a raw query string, percent-encoded once. */
function serializeQuery(query: Record<string, string | string[]>): string {
    const pairs: string[] = [];
    for (const [name, value] of Object.entries(query)) {
        const values = Array.isArray(value) ? value : [value];
        for (const item of values) {
            pairs.push(`${encodeURIComponent(name)}=${encodeURIComponent(item)}`);
        }
    }
    return pairs.join("&");
}

/** The verification request of a signed request: the adapter's view of it on the wire. */
function verificationRequestOf(
    signedHeaders: Record<string, string | undefined>,
    method: string,
    rawPath: string,
    rawQuery: string,
    body: Buffer
): ReceivedRequestForVerification {
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(signedHeaders)) {
        if (value !== undefined) headers[name] = value;
    }
    return { method, path: rawPath, query: parseQueryParameters(rawQuery), headers, body };
}

async function verify(request: ReceivedRequestForVerification, overrides: { readonly now?: Date; readonly maxSkewMs?: number } = {}) {
    return await verifySigV4Request(request, {
        accessKey: ACCESS_KEY,
        secretKey: SECRET_KEY,
        ...(overrides.now === undefined ? {} : { now: overrides.now }),
        ...(overrides.maxSkewMs === undefined ? {} : { maxSkewMs: overrides.maxSkewMs }),
    });
}

function expectDenied(result: Awaited<ReturnType<typeof verify>>, messagePattern: RegExp): void {
    expect(result.ok).toBe(false);
    if (!result.ok) {
        expect(result.message).toMatch(messagePattern);
    }
}

const EMPTY_BODY = Buffer.alloc(0);

function sha256Hex(body: Buffer): string {
    return crypto.createHash("sha256").update(binaryView(body)).digest("hex");
}

describe("verifySigV4Request: accepted requests", () => {
    it("verifies a PutObject signed with a literal payload hash", async () => {
        const body = Buffer.from("file content");
        const signed = await signRequest({
            method: "PUT",
            path: "/vault-bucket/folder/note.md",
            headers: { "x-amz-content-sha256": sha256Hex(body) },
            body,
        });
        const result = await verify(verificationRequestOf(signed, "PUT", "/vault-bucket/folder/note.md", "", body), { now: SIGNING_DATE });
        expect(result.ok).toBe(true);
    });

    it("verifies a body-less read signed without a payload-hash header", async () => {
        const signed = await signRequest({ method: "GET", path: "/vault-bucket/note.md", headers: {}, body: EMPTY_BODY });
        const result = await verify(verificationRequestOf(signed, "GET", "/vault-bucket/note.md", "", EMPTY_BODY), { now: SIGNING_DATE });
        expect(result.ok).toBe(true);
    });

    it("verifies the UNSIGNED-PAYLOAD mode, signed and unsigned alike", async () => {
        const body = Buffer.from("streamed content");
        const signedSigned = await signRequest({
            method: "PUT",
            path: "/vault-bucket/note.md",
            headers: { "x-amz-content-sha256": "UNSIGNED-PAYLOAD" },
            body,
        });
        expect((await verify(verificationRequestOf(signedSigned, "PUT", "/vault-bucket/note.md", "", body), { now: SIGNING_DATE })).ok).toBe(true);

        const signedUnsigned = await signRequest(
            {
                method: "PUT",
                path: "/vault-bucket/note.md",
                headers: { "x-amz-content-sha256": "UNSIGNED-PAYLOAD" },
                body,
            },
            { unsignableHeaders: new Set(["x-amz-content-sha256"]) }
        );
        expect((await verify(verificationRequestOf(signedUnsigned, "PUT", "/vault-bucket/note.md", "", body), { now: SIGNING_DATE })).ok).toBe(true);
    });

    it("verifies a literal payload hash the client left unsigned", async () => {
        const body = Buffer.from("file content");
        const signed = await signRequest(
            {
                method: "PUT",
                path: "/vault-bucket/note.md",
                headers: { "x-amz-content-sha256": sha256Hex(body) },
                body,
            },
            { unsignableHeaders: new Set(["x-amz-content-sha256"]) }
        );
        const result = await verify(verificationRequestOf(signed, "PUT", "/vault-bucket/note.md", "", body), { now: SIGNING_DATE });
        expect(result.ok).toBe(true);
    });

    it("accepts the request's own signing region and any credential-scope date within the skew", async () => {
        const signed = await signRequest({ method: "GET", path: "/vault-bucket/note.md", headers: {}, body: EMPTY_BODY }, { region: "eu-central-1" });
        expect((await verify(verificationRequestOf(signed, "GET", "/vault-bucket/note.md", "", EMPTY_BODY), { now: SIGNING_DATE })).ok).toBe(true);

        const fourteenMinutesEarlier = new Date(SIGNING_DATE.getTime() - 14 * 60 * 1000);
        const oldSigned = await signRequest({ method: "GET", path: "/vault-bucket/note.md", headers: {}, body: EMPTY_BODY }, { signingDate: fourteenMinutesEarlier });
        expect((await verify(verificationRequestOf(oldSigned, "GET", "/vault-bucket/note.md", "", EMPTY_BODY), { now: SIGNING_DATE })).ok).toBe(true);
    });

    it("accepts a signature given in upper-case hexadecimal", async () => {
        const signed = await signRequest({ method: "GET", path: "/vault-bucket/note.md", headers: {}, body: EMPTY_BODY });
        const authorization = signed["authorization"] as string;
        const uppered = authorization.replace(/Signature=([0-9a-f]+)/u, (_match, signature: string) => `Signature=${signature.toUpperCase()}`);
        const headers = { ...signed, authorization: uppered };
        expect((await verify(verificationRequestOf(headers, "GET", "/vault-bucket/note.md", "", EMPTY_BODY), { now: SIGNING_DATE })).ok).toBe(true);
    });

    it("verifies listing query parameters, repeated parameters, and percent-encoded paths", async () => {
        const query = { "list-type": "2", prefix: "folder/", "max-keys": "2", marker: "a b" };
        const rawQuery = serializeQuery(query);
        const signed = await signRequest({ method: "GET", path: "/vault-bucket", query, headers: {}, body: EMPTY_BODY });
        const result = await verify(verificationRequestOf(signed, "GET", "/vault-bucket", rawQuery, EMPTY_BODY), { now: SIGNING_DATE });
        expect(result.ok).toBe(true);

        const repeated = serializeQuery({ a: ["1", "2"], b: "x" });
        const repeatedSigned = await signRequest({ method: "GET", path: "/vault-bucket", query: { a: ["1", "2"], b: "x" }, headers: {}, body: EMPTY_BODY });
        expect((await verify(verificationRequestOf(repeatedSigned, "GET", "/vault-bucket", repeated, EMPTY_BODY), { now: SIGNING_DATE })).ok).toBe(true);

        // A valueless occurrence inside a repeated parameter is canonicalised
        // as an empty value on both sides.
        const valuelessSigned = await signRequest({ method: "GET", path: "/vault-bucket", query: { a: ["1", ""] }, headers: {}, body: EMPTY_BODY });
        expect((await verify(verificationRequestOf(valuelessSigned, "GET", "/vault-bucket", "a=1&a", EMPTY_BODY), { now: SIGNING_DATE })).ok).toBe(true);

        const escapedPath = "/vault-bucket/my%20note%20%E2%82%AC.md";
        const escapedSigned = await signRequest({ method: "GET", path: escapedPath, headers: {}, body: EMPTY_BODY });
        expect((await verify(verificationRequestOf(escapedSigned, "GET", escapedPath, "", EMPTY_BODY), { now: SIGNING_DATE })).ok).toBe(true);
    });

    it("verifies a tampered body when the client signed a literal payload hash, because the signature covers the declared hash and not the bytes; the adapter enforces the body's consistency against the declared hash separately", async () => {
        const body = Buffer.from("file content");
        const signed = await signRequest({
            method: "PUT",
            path: "/vault-bucket/note.md",
            headers: { "x-amz-content-sha256": sha256Hex(body) },
            body,
        });
        const tampered = Buffer.from("tampered content!");
        const result = await verify(verificationRequestOf(signed, "PUT", "/vault-bucket/note.md", "", tampered), { now: SIGNING_DATE });
        expect(result.ok).toBe(true);
    });
});

describe("verifySigV4Request: rejected requests", () => {
    it("rejects a tampered signed header with SignatureDoesNotMatch", async () => {
        const body = Buffer.from("file content");
        const signed = await signRequest({
            method: "PUT",
            path: "/vault-bucket/note.md",
            headers: { "x-amz-content-sha256": sha256Hex(body) },
            body,
        });
        const headers = { ...signed, "x-amz-content-sha256": sha256Hex(Buffer.from("other content")) };
        const result = await verify(verificationRequestOf(headers, "PUT", "/vault-bucket/note.md", "", body), { now: SIGNING_DATE });
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.code).toBe("SignatureDoesNotMatch");
    });

    it("rejects a tampered path or query with SignatureDoesNotMatch", async () => {
        const signed = await signRequest({
            method: "GET",
            path: "/vault-bucket/note.md",
            query: { prefix: "folder/" },
            headers: {},
            body: EMPTY_BODY,
        });
        const tamperedPath = await verify(verificationRequestOf(signed, "GET", "/vault-bucket/other.md", serializeQuery({ prefix: "folder/" }), EMPTY_BODY), { now: SIGNING_DATE });
        expect(tamperedPath.ok).toBe(false);
        if (!tamperedPath.ok) expect(tamperedPath.code).toBe("SignatureDoesNotMatch");

        const tamperedQuery = await verify(verificationRequestOf(signed, "GET", "/vault-bucket/note.md", serializeQuery({ prefix: "elsewhere/" }), EMPTY_BODY), { now: SIGNING_DATE });
        expect(tamperedQuery.ok).toBe(false);
        if (!tamperedQuery.ok) expect(tamperedQuery.code).toBe("SignatureDoesNotMatch");
    });

    it("rejects an unknown access key with InvalidAccessKeyId", async () => {
        const signed = await signRequest({ method: "GET", path: "/vault-bucket/note.md", headers: {}, body: EMPTY_BODY }, { accessKey: "other-user" });
        const result = await verify(verificationRequestOf(signed, "GET", "/vault-bucket/note.md", "", EMPTY_BODY), { now: SIGNING_DATE });
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.code).toBe("InvalidAccessKeyId");
    });

    it("rejects a wrong secret with SignatureDoesNotMatch", async () => {
        const signed = await signRequest({ method: "GET", path: "/vault-bucket/note.md", headers: {}, body: EMPTY_BODY }, { secretKey: `${SECRET_KEY}x` });
        const result = await verify(verificationRequestOf(signed, "GET", "/vault-bucket/note.md", "", EMPTY_BODY), { now: SIGNING_DATE });
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.code).toBe("SignatureDoesNotMatch");
    });

    it("rejects a request signed for another service with AccessDenied", async () => {
        const signed = await signRequest({ method: "GET", path: "/vault-bucket/note.md", headers: {}, body: EMPTY_BODY }, { service: "sts" });
        const result = await verify(verificationRequestOf(signed, "GET", "/vault-bucket/note.md", "", EMPTY_BODY), { now: SIGNING_DATE });
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.code).toBe("AccessDenied");
    });

    it("rejects a signing date too far from the current time with RequestTimeTooSkewed", async () => {
        const twentyMinutesEarlier = new Date(SIGNING_DATE.getTime() - 20 * 60 * 1000);
        const oldSigned = await signRequest({ method: "GET", path: "/vault-bucket/note.md", headers: {}, body: EMPTY_BODY }, { signingDate: twentyMinutesEarlier });
        const oldResult = await verify(verificationRequestOf(oldSigned, "GET", "/vault-bucket/note.md", "", EMPTY_BODY), { now: SIGNING_DATE });
        expect(oldResult.ok).toBe(false);
        if (!oldResult.ok) expect(oldResult.code).toBe("RequestTimeTooSkewed");

        const sixteenMinutesLater = new Date(SIGNING_DATE.getTime() + 16 * 60 * 1000);
        const futureSigned = await signRequest({ method: "GET", path: "/vault-bucket/note.md", headers: {}, body: EMPTY_BODY }, { signingDate: sixteenMinutesLater });
        const futureResult = await verify(verificationRequestOf(futureSigned, "GET", "/vault-bucket/note.md", "", EMPTY_BODY), { now: SIGNING_DATE });
        expect(futureResult.ok).toBe(false);
        if (!futureResult.ok) expect(futureResult.code).toBe("RequestTimeTooSkewed");
    });

    it("rejects a missing Authorization header with AccessDenied", async () => {
        const signed = await signRequest({ method: "GET", path: "/vault-bucket/note.md", headers: {}, body: EMPTY_BODY });
        const headers = { ...signed };
        delete headers["authorization"];
        expectDenied(await verify(verificationRequestOf(headers, "GET", "/vault-bucket/note.md", "", EMPTY_BODY), { now: SIGNING_DATE }), /Authorization header/);
    });

    it("rejects a malformed Authorization header with AccessDenied", async () => {
        const request: ReceivedRequestForVerification = {
            method: "GET",
            path: "/vault-bucket/note.md",
            query: {},
            headers: { host: HOST, "x-amz-date": "20260115T120000Z", authorization: "AWS4-HMAC-SHA256 garbage" },
            body: EMPTY_BODY,
        };
        expectDenied(await verify(request, { now: SIGNING_DATE }), /not a well-formed/);
    });

    it("rejects date-only signing: the x-amz-date header is required", async () => {
        const signed = await signRequest({ method: "GET", path: "/vault-bucket/note.md", headers: {}, body: EMPTY_BODY });
        const authorization = signed["authorization"] as string;
        const signedHeaders = /SignedHeaders=([^,]+)/u.exec(authorization)?.[1] ?? "";
        const withoutDate = signedHeaders
            .split(";")
            .filter((name) => name !== "x-amz-date")
            .join(";");
        const headers = { ...signed, "x-amz-date": undefined, authorization: authorization.replace(/SignedHeaders=[^,]+/u, `SignedHeaders=${withoutDate}`) };
        expectDenied(await verify(verificationRequestOf(headers, "GET", "/vault-bucket/note.md", "", EMPTY_BODY), { now: SIGNING_DATE }), /x-amz-date/);
    });

    it("rejects a request whose SignedHeaders omit the host with AccessDenied", async () => {
        const signed = await signRequest({ method: "GET", path: "/vault-bucket/note.md", headers: {}, body: EMPTY_BODY });
        const authorization = signed["authorization"] as string;
        const signedHeaders = /SignedHeaders=([^,]+)/u.exec(authorization)?.[1] ?? "";
        const withoutHost = signedHeaders
            .split(";")
            .filter((name) => name !== "host")
            .join(";");
        const headers = { ...signed, authorization: authorization.replace(/SignedHeaders=[^,]+/u, `SignedHeaders=${withoutHost}`) };
        expectDenied(await verify(verificationRequestOf(headers, "GET", "/vault-bucket/note.md", "", EMPTY_BODY), { now: SIGNING_DATE }), /host/);
    });

    it("rejects a missing signed header with SignatureDoesNotMatch", async () => {
        const body = Buffer.from("file content");
        const signed = await signRequest({
            method: "PUT",
            path: "/vault-bucket/note.md",
            headers: { "x-amz-content-sha256": sha256Hex(body) },
            body,
        });
        const headers = { ...signed, "x-amz-content-sha256": undefined };
        expectDenied(await verify(verificationRequestOf(headers, "PUT", "/vault-bucket/note.md", "", body), { now: SIGNING_DATE }), /missing from the received request/);
    });

    it("rejects a credential scope whose date disagrees with the x-amz-date header", async () => {
        const signed = await signRequest({ method: "GET", path: "/vault-bucket/note.md", headers: {}, body: EMPTY_BODY });
        const authorization = signed["authorization"] as string;
        const headers = {
            ...signed,
            authorization: authorization.replace(/Credential=[^,]+/u, `Credential=${ACCESS_KEY}/20200101/us-east-1/s3/aws4_request`),
        };
        expectDenied(await verify(verificationRequestOf(headers, "GET", "/vault-bucket/note.md", "", EMPTY_BODY), { now: SIGNING_DATE }), /credential scope/i);
    });

    it("rejects a malformed x-amz-date header with AccessDenied", async () => {
        const signed = await signRequest({ method: "GET", path: "/vault-bucket/note.md", headers: {}, body: EMPTY_BODY });
        const headers = { ...signed, "x-amz-date": "2026-01-15" };
        expectDenied(await verify(verificationRequestOf(headers, "GET", "/vault-bucket/note.md", "", EMPTY_BODY), { now: SIGNING_DATE }), /ISO 8601/);
    });

    it("rejects a missing x-amz-date header listed in SignedHeaders with AccessDenied", async () => {
        const signed = await signRequest({ method: "GET", path: "/vault-bucket/note.md", headers: {}, body: EMPTY_BODY });
        const headers = { ...signed, "x-amz-date": undefined };
        expectDenied(await verify(verificationRequestOf(headers, "GET", "/vault-bucket/note.md", "", EMPTY_BODY), { now: SIGNING_DATE }), /no x-amz-date header/);
    });
});

describe("parseQueryParameters", () => {
    it("parses the empty query into an empty bag", () => {
        expect(parseQueryParameters("")).toEqual({});
    });

    it("parses name-value pairs, decoding once", () => {
        expect(parseQueryParameters("a=1&b=2")).toEqual({ a: "1", b: "2" });
        expect(parseQueryParameters("prefix=folder%2F")).toEqual({ prefix: "folder/" });
        expect(parseQueryParameters("a=a%20b")).toEqual({ a: "a b" });
        expect(parseQueryParameters("a%2Db=1")).toEqual({ "a-b": "1" });
    });

    it("carries a valueless parameter as null and skips empty segments", () => {
        expect(parseQueryParameters("acl")).toEqual({ acl: null });
        expect(parseQueryParameters("a=1&")).toEqual({ a: "1" });
        expect(parseQueryParameters("prefix=")).toEqual({ prefix: "" });
    });

    it("collects repeated parameters into arrays, valueless occurrences as empty values", () => {
        expect(parseQueryParameters("a=1&a=2")).toEqual({ a: ["1", "2"] });
        expect(parseQueryParameters("a=1&a=2&a=3")).toEqual({ a: ["1", "2", "3"] });
        expect(parseQueryParameters("a=1&a")).toEqual({ a: ["1", ""] });
        expect(parseQueryParameters("a&a=1")).toEqual({ a: ["", "1"] });
    });

    it("keeps a malformed percent-escape as received", () => {
        expect(parseQueryParameters("a=%ZZ")).toEqual({ a: "%ZZ" });
    });
});
