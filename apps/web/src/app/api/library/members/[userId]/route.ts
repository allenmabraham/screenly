import { z } from "zod";

import { removeWorkspaceMember } from "@/features/auth/remove-member";
import { canManageWorkspace } from "@/features/auth/users";
import { apiErrorResponse } from "@/lib/api";
import {
  getRequestAuth,
  workspaceForbiddenResponse,
  workspaceUnauthorizedResponse,
} from "@/lib/session";

export const runtime = "nodejs";

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ userId: string }> },
) {
  try {
    const auth = await getRequestAuth(request);
    if (!auth) {
      return workspaceUnauthorizedResponse();
    }
    if (!canManageWorkspace(auth.workspace.role)) {
      return workspaceForbiddenResponse();
    }

    // A different tab may have changed the active workspace cookie.
    const expectedWorkspace = new URL(request.url).searchParams.get(
      "workspaceId",
    );
    if (expectedWorkspace !== null && expectedWorkspace !== auth.workspace.id) {
      return Response.json(
        {
          error: {
            code: "workspace_changed",
            message: "Refresh to confirm the active workspace.",
          },
        },
        { status: 409 },
      );
    }
    const result = await removeWorkspaceMember(
      auth.workspace.id,
      auth.user.id,
      z
        .uuid()
        .parse((await params).userId)
        .toLowerCase(),
    );
    if (result === "forbidden") {
      return Response.json(
        {
          error: {
            code: "forbidden",
            message: "You cannot remove this member.",
          },
        },
        { status: 403 },
      );
    }
    if (result === "not_found") {
      return Response.json(
        {
          error: {
            code: "member_not_found",
            message: "This person is no longer a member.",
          },
        },
        { status: 404 },
      );
    }
    return new Response(null, { status: 204 });
  } catch (error) {
    return apiErrorResponse(error);
  }
}
