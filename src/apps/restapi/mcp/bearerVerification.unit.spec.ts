import { describe, expect, it } from "vitest";
import { verifyBearerAuthorization } from "./bearerVerification";

/**
 * The bearer comparison is security-relevant, so the tests pin its behaviour
 * through its pure signature: the correct token is accepted, every malformed
 * or wrong presentation is refused, and the refusal does not depend on the
 * token's length leaking through the comparison.
 */

const PASSWORD = "frontend-password-secret";

describe("verifyBearerAuthorization", () => {
    it("accepts the exact frontend password as a bearer token", () => {
        expect(verifyBearerAuthorization(`Bearer ${PASSWORD}`, PASSWORD)).toEqual({ ok: true });
    });

    it("matches the bearer scheme case-insensitively, as HTTP requires", () => {
        expect(verifyBearerAuthorization(`bearer ${PASSWORD}`, PASSWORD)).toEqual({ ok: true });
        expect(verifyBearerAuthorization(`BEARER ${PASSWORD}`, PASSWORD)).toEqual({ ok: true });
    });

    it("compares the token case-sensitively", () => {
        const outcome = verifyBearerAuthorization(`Bearer ${PASSWORD.toUpperCase()}`, PASSWORD);
        expect(outcome.ok).toBe(false);
    });

    it("refuses a request without an Authorization header", () => {
        const outcome = verifyBearerAuthorization(undefined, PASSWORD);
        expect(outcome.ok).toBe(false);
        if (!outcome.ok) expect(outcome.message).toContain("no Authorization header");
    });

    it("refuses other authentication schemes", () => {
        for (const header of [`Basic ${PASSWORD}`, `Digest ${PASSWORD}`, PASSWORD, "Bearer"]) {
            const outcome = verifyBearerAuthorization(header, PASSWORD);
            expect(outcome.ok, `the header '${header}' should be refused`).toBe(false);
            if (!outcome.ok) expect(outcome.message).toContain("bearer token");
        }
    });

    it("refuses an empty bearer token", () => {
        const outcome = verifyBearerAuthorization("Bearer ", PASSWORD);
        expect(outcome.ok).toBe(false);
        if (!outcome.ok) expect(outcome.message).toContain("empty");
    });

    it("refuses a wrong token, of a different or the same length", () => {
        const shorter = verifyBearerAuthorization("Bearer short", PASSWORD);
        expect(shorter.ok).toBe(false);
        const sameLength = verifyBearerAuthorization(`Bearer ${"x".repeat(PASSWORD.length)}`, PASSWORD);
        expect(sameLength.ok).toBe(false);
        const nearMiss = verifyBearerAuthorization(`Bearer ${PASSWORD.slice(0, -1)}!`, PASSWORD);
        expect(nearMiss.ok).toBe(false);
        for (const outcome of [shorter, sameLength, nearMiss]) {
            if (!outcome.ok) expect(outcome.message).toContain("does not match");
        }
    });

    it("refuses an empty configured password rather than accepting any token", () => {
        // The surface is always on with a required password; an empty
        // configuration must not become an open door.
        const outcome = verifyBearerAuthorization("Bearer anything", "");
        expect(outcome.ok).toBe(false);
    });
});