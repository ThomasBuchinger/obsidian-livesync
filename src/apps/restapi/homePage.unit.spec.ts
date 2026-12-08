import { describe, expect, it } from "vitest";
import { renderHomePage, type HomePageData } from "./homePage";
import type { StatusProjection } from "./statusProjection";

/**
 * The home page renders the status projection, the file count, and the S3
 * connection guide as a plain HTML string with no CSS and no scripts. Every
 * interpolated value is HTML-escaped.
 */

function statusFor(overrides: Partial<StatusProjection> = {}): StatusProjection {
    return {
        remoteLocked: false,
        deviceAccepted: true,
        remoteEstimatedSize: 12345,
        coverage: { lastOutcome: "completed", upToDate: true },
        ...overrides,
    };
}

function dataFor(overrides: Partial<HomePageData> = {}): HomePageData {
    return {
        status: statusFor(),
        fileCount: 42,
        endpoint: "http://127.0.0.1:30012",
        bucket: "unit-bucket",
        ...overrides,
    };
}

describe("renderHomePage", () => {
    it("renders the sync status and the amount of files which exist", () => {
        const page = renderHomePage(dataFor());
        expect(page.startsWith("<!DOCTYPE html>")).toBe(true);
        expect(page).toContain("<title>Self-hosted LiveSync restapi</title>");
        expect(page).toContain("Remote locked: no");
        expect(page).toContain("Device accepted: yes");
        expect(page).toContain("Last replication: completed");
        expect(page).toContain("Up to date: yes");
        expect(page).toContain("Remote estimated size: 12345 bytes");
        expect(page).toContain("42 files exist in the synchronised vault.");
    });

    it("renders the lock and the acceptance states and the unavailable size", () => {
        const page = renderHomePage(dataFor({ status: statusFor({ remoteLocked: true, deviceAccepted: false, remoteEstimatedSize: null }) }));
        expect(page).toContain("Remote locked: yes");
        expect(page).toContain("Device accepted: no");
        expect(page).toContain("Remote estimated size: unavailable");
    });

    it("reports the singular file count and the unavailable file count", () => {
        expect(renderHomePage(dataFor({ fileCount: 1 }))).toContain("1 file exists in the synchronised vault.");
        expect(renderHomePage(dataFor({ fileCount: null }))).toContain("The file count is unavailable.");
    });

    it("carries the blocked reason of a blocked replication", () => {
        const page = renderHomePage(
            dataFor({
                status: statusFor({ coverage: { lastOutcome: "blocked", blockedReason: "rate-limited", upToDate: false } }),
            })
        );
        expect(page).toContain("Last replication: blocked");
        expect(page).toContain("Blocked reason: rate-limited");
        expect(page).toContain("Up to date: no");
    });

    it("names the served bucket and the endpoint of the S3 connection guide", () => {
        const page = renderHomePage(dataFor());
        expect(page).toContain("Connecting to the S3 file API");
        expect(page).toContain("The S3 file API of this instance serves the bucket 'unit-bucket'.");
        expect(page).toContain("http://127.0.0.1:30012/unit-bucket/key");
        expect(page).toContain("LIVESYNC_RESTAPI_USERNAME");
        expect(page).toContain("LIVESYNC_RESTAPI_PASSWORD");
        expect(page).toContain("Signature Version 4");
        expect(page).toContain("path-style");
        expect(page).toContain("ListObjectsV2");
    });

    it("reports the disabled S3 file API when no bucket is served", () => {
        const page = renderHomePage(dataFor({ bucket: undefined }));
        expect(page).toContain("the S3 file API is disabled for this instance");
        expect(page).toContain("http://127.0.0.1:30012/bucket/key");
    });

    it("escapes the interpolated values", () => {
        const page = renderHomePage(
            dataFor({
                bucket: "a\"<b>&c",
                status: statusFor({ coverage: { lastOutcome: "blocked", blockedReason: "<script>alert(1)</script>", upToDate: false } }),
            })
        );
        expect(page).toContain("&quot;&lt;b&gt;&amp;c");
        expect(page).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
        expect(page).not.toContain("<script");
    });

    it("holds no CSS and no scripts", () => {
        const page = renderHomePage(dataFor());
        expect(page).not.toContain("<style");
        expect(page).not.toContain("<script");
        expect(page).not.toContain("style=");
    });
});