import { z } from "zod";

import {
  authenticateDeviceRequest,
  createDeviceSession,
  deviceUnauthorizedResponse,
  revokeDeviceSession,
} from "@/features/auth/device-sessions";
import {
  authenticateCredentials,
  listUserWorkspaces,
} from "@/features/auth/users";
import { apiErrorResponse } from "@/lib/api";
import { credentialAttempt, rateLimitedResponse } from "@/lib/rate-limit";

export const runtime = "nodejs";

const loginSchema = z.object({
  username: z.string().trim().min(1).max(64),
  password: z.string().min(1).max(1_024),
  deviceName: z.string().trim().min(1).max(120),
});

export async function POST(request: Request) {
  try {
    const input = loginSchema.parse(await request.json());
    const attempt = credentialAttempt(request, input.username);
    const decision = attempt.check();
    if (!decision.allowed) {
      return rateLimitedResponse(decision);
    }

    const user = await authenticateCredentials(input.username, input.password);
    const workspaces = user ? await listUserWorkspaces(user.id) : [];
    const activeWorkspace = workspaces[0];

    if (!user || !activeWorkspace) {
      attempt.failure();
      return invalidCredentialsResponse();
    }

    const session = await createDeviceSession(
      user.id,
      input.deviceName,
      activeWorkspace.id,
    );
    if (!session) {
      return invalidCredentialsResponse();
    }

    attempt.success();
    return Response.json(
      { ...session, user, workspaces },
      { status: 201, headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    return apiErrorResponse(error);
  }
}

export async function GET(request: Request) {
  try {
    const authentication = await authenticateDeviceRequest(request);
    if (!authentication) {
      return deviceUnauthorizedResponse();
    }

    return Response.json({
      user: authentication.user,
      workspaces: await listUserWorkspaces(authentication.user.id),
      sessionExpiresAt: authentication.expiresAt,
    });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

export async function DELETE(request: Request) {
  try {
    const revokedSession = await revokeDeviceSession(request);
    if (!revokedSession) {
      return deviceUnauthorizedResponse();
    }

    return new Response(null, { status: 204 });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

function invalidCredentialsResponse() {
  return Response.json(
    {
      error: {
        code: "invalid_credentials",
        message: "The username or password is incorrect.",
      },
    },
    { status: 401 },
  );
}
