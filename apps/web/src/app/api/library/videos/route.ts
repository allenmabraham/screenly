import { z } from "zod";

import { listLibraryVideos } from "@/features/videos/library-service";
import { apiErrorResponse } from "@/lib/api";
import { getRequestAuth, workspaceUnauthorizedResponse } from "@/lib/session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const querySchema = z.string().trim().max(120).optional();

export async function GET(request: Request) {
  const authentication = await getRequestAuth(request);
  if (!authentication) {
    return workspaceUnauthorizedResponse();
  }

  try {
    const params = new URL(request.url).searchParams;
    const query = querySchema.parse(params.get("q") ?? undefined);
    const page = z.coerce
      .number()
      .int()
      .positive()
      .max(1_000_000)
      .parse(params.get("page") ?? 1);
    const result = await listLibraryVideos(
      authentication.workspace.id,
      query,
      undefined,
      "newest",
      page,
    );

    return Response.json(result, {
      headers: {
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    return apiErrorResponse(error);
  }
}
