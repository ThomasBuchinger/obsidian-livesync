import type { StatusProjection } from "./statusProjection";

/**
 * The root-path home page: a small, plain HTML page (hardcoded string, no CSS)
 * which reports the sync status, the amount of files which exist, and a quick
 * guide for connecting to the S3 file API. The page holds no policy of its own;
 * it renders the status projection and the file count the host hands it.
 */

/** The data the home page renders. */
export interface HomePageData {
    /** The status projection of the device. */
    readonly status: StatusProjection;
    /** The amount of files which exist, or null when the count cannot be read. */
    readonly fileCount: number | null;
    /** The endpoint clients connect to, for example 'http://localhost:30012'. */
    readonly endpoint: string;
    /** The served bucket identifier, or undefined when the host serves no S3. */
    readonly bucket: string | undefined;
}

/** Escapes the characters which carry meaning inside HTML text. */
function escapeHtml(value: string): string {
    return value
        .replace(/&/gu, "&amp;")
        .replace(/</gu, "&lt;")
        .replace(/>/gu, "&gt;")
        .replace(/"/gu, "&quot;");
}

function yesNo(value: boolean): string {
    return value ? "yes" : "no";
}

function formatSize(size: number | null): string {
    return size === null ? "unavailable" : `${size} bytes`;
}

/**
 * Renders the home page from the given data. The markup is a hardcoded string
 * with no CSS and no scripts; every interpolated value is HTML-escaped.
 */
export function renderHomePage(data: HomePageData): string {
    const { status, fileCount, endpoint, bucket } = data;

    const blockedReasonLine =
        status.coverage.blockedReason === undefined
            ? ""
            : `\n<li>Blocked reason: ${escapeHtml(status.coverage.blockedReason)}</li>`;

    const fileCountLine =
        fileCount === null
            ? "<p>The file count is unavailable.</p>"
            : `<p>${fileCount} ${fileCount === 1 ? "file exists" : "files exist"} in the synchronised vault.</p>`;

    const s3Intro =
        bucket === undefined
            ? "<p>The active remote configuration carries no bucket identifier, so the S3 file API is disabled for this instance.</p>"
            : `<p>The S3 file API of this instance serves the bucket '${escapeHtml(bucket)}'.</p>`;

    const exampleObjectUrl = `${escapeHtml(endpoint)}/${escapeHtml(bucket ?? "bucket")}/key`;

    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Self-hosted LiveSync restapi</title>
</head>
<body>
<h1>Self-hosted LiveSync restapi</h1>
<h2>Sync status</h2>
<ul>
<li>Remote locked: ${yesNo(status.remoteLocked)}</li>
<li>Device accepted: ${yesNo(status.deviceAccepted)}</li>
<li>Last replication: ${escapeHtml(status.coverage.lastOutcome)}</li>
<li>Up to date: ${yesNo(status.coverage.upToDate)}</li>${blockedReasonLine}
<li>Remote estimated size: ${formatSize(status.remoteEstimatedSize)}</li>
</ul>
<h2>Files</h2>
${fileCountLine}
<h2>Connecting to the S3 file API</h2>
${s3Intro}
<ol>
<li>Configure your S3 client with the endpoint ${escapeHtml(endpoint)} and path-style addressing: the bucket name is the first path segment, so an object reads as ${exampleObjectUrl}.</li>
<li>Authenticate with Signature Version 4, using the S3 frontend credential pair of this instance: the access key is the LIVESYNC_RESTAPI_USERNAME environment variable, and the secret key is the LIVESYNC_RESTAPI_PASSWORD environment variable. Any signing region is accepted.</li>
<li>The admitted operations are PutObject, GetObject, HeadObject, DeleteObject, and ListObjectsV2. The legacy ListObjects listing is not supported; a listing of the bucket root requires list-type=2.</li>
<li>Every operation refreshes from the remote first, so a listing or a read reflects the state of the synchronised vault.</li>
</ol>
<h2>Other endpoints</h2>
<ul>
<li>GET /healthz: liveness probe; an empty 200 body.</li>
<li>GET /_status: the status projection as JSON.</li>
</ul>
</body>
</html>
`;
}