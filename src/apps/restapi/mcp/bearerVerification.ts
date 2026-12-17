import crypto from "node:crypto";
import { binaryView } from "@/apps/restapi/s3/binary";

/**
 * Bearer verification for the MCP surface. The surface authenticates with the
 * existing frontend password presented as an `Authorization: Bearer` header —
 * one frontend secret, two wire surfaces. The comparison is security-relevant,
 * so it is composed as a pure function and tested as such, in the style of
 * the signature verification: a token-comparison bug is a security bug.
 *
 * The raw secret travels on every request, so the surface requires TLS
 * termination or a trusted network; that is an operational requirement and
 * not a code feature.
 */

/** The bearer verification outcome: accepted, or refused with a stable message. */
export type BearerVerificationOutcome = { readonly ok: true } | { readonly ok: false; readonly message: string };

/** The HTTP authentication scheme of the bearer token, case-insensitively. */
const BEARER_SCHEME = "bearer";

function denied(message: string): BearerVerificationOutcome {
    return { ok: false, message };
}

/**
 * Compare two bearer tokens in constant time. The comparison follows the
 * signature precedent: a length difference is answered without the comparison
 * (the length of a secret is not the secret), and equal-length comparisons
 * run to completion through `crypto.timingSafeEqual`.
 */
function bearerTokensEqual(presented: string, expected: string): boolean {
    const presentedBuffer = Buffer.from(presented, "utf-8");
    const expectedBuffer = Buffer.from(expected, "utf-8");
    if (presentedBuffer.length !== expectedBuffer.length) return false;
    return crypto.timingSafeEqual(binaryView(presentedBuffer), binaryView(expectedBuffer));
}

/**
 * Verify the Authorization header of one MCP request against the configured
 * frontend password. The function is pure: it depends only on its arguments.
 * The scheme is matched case-insensitively, as HTTP requires, while the token
 * itself is compared case-sensitively.
 */
export function verifyBearerAuthorization(authorization: string | undefined, expectedToken: string): BearerVerificationOutcome {
    if (authorization === undefined) {
        return denied("The request carries no Authorization header.");
    }
    const spaceIndex = authorization.indexOf(" ");
    if (spaceIndex === -1) {
        return denied("The Authorization header does not present a bearer token.");
    }
    const scheme = authorization.slice(0, spaceIndex);
    const token = authorization.slice(spaceIndex + 1);
    if (scheme.toLowerCase() !== BEARER_SCHEME) {
        return denied("The Authorization header does not present a bearer token.");
    }
    if (token === "") {
        return denied("The Authorization header carries an empty bearer token.");
    }
    if (!bearerTokensEqual(token, expectedToken)) {
        return denied("The bearer token does not match the configured frontend password.");
    }
    return { ok: true };
}