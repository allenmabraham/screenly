import {
  getRelease,
  getReleaseFileName,
  isReleasePlatform,
} from "@/lib/release";
import {
  releaseUnavailableResponse,
  unknownPlatformResponse,
} from "@/lib/release-responses";
import { getDownloadUrl } from "@/lib/storage";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ platform: string }> },
) {
  const { platform } = await params;
  if (!isReleasePlatform(platform)) {
    return unknownPlatformResponse();
  }

  // External fallback URLs are linked directly on /download, never redirected
  // by this storage-only endpoint. Pin this response to the immutable build.
  const release = await getRelease(platform, true);
  if (!release) {
    return releaseUnavailableResponse(platform);
  }

  const name = getReleaseFileName(platform, release.version);
  const signedURL = await getDownloadUrl(`releases/${name}`, name);

  return Response.redirect(signedURL, 307);
}
