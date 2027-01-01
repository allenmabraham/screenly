import { z } from "zod";

import {
  authenticateDeviceRequest,
  deviceUnauthorizedResponse,
  switchDeviceWorkspace,
} from "@/features/auth/device-sessions";
import { apiErrorResponse } from "@/lib/api";

export const runtime = "nodejs";

const switchWorkspaceSchema = z.object({
  workspaceId: z.uuid(),
  deviceName: z.string().trim().min(1).max(120),
});

export async function POST(request: Request) {
  try {
    const authentication = await authenticateDeviceRequest(request);
    if (!authentication) {
      return deviceUnauthorizedResponse();
    }

    const input = switchWorkspaceSchema.parse(await request.json());
    const result = await switchDeviceWorkspace(
      authentication.user.id,
      authentication.sessionId,
      input.workspaceId,
    );
    if (result === "unauthorized") {
      return deviceUnauthorizedResponse();
    }
    if (!result) {
      return Response.json(
        {
          error: {
            code: "workspace_not_found",
            message: "You are not a member of that workspace.",
          },
        },
        { status: 404 },
      );
    }

    return Response.json(result, {
      status: 201,
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    return apiErrorResponse(error);
  }
}
