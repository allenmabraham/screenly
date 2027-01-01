import type { Metadata } from "next";
import { redirect } from "next/navigation";

import { AuthShell } from "@/components/auth/auth-shell";
import { LoginForm } from "@/components/auth/login-form";
import { recordingPath, validRecordingSlug } from "@/features/videos/access";
import { getCookieSessionAuth } from "@/lib/session";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Sign in",
};

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ recording?: string | string[] }>;
}) {
  const { recording } = await searchParams;
  const destination = validRecordingSlug(recording)
    ? recordingPath(recording)
    : "/library";
  if (await getCookieSessionAuth()) {
    redirect(destination);
  }

  return (
    <AuthShell
      description={
        destination === "/library"
          ? "Open your library to watch and share recordings."
          : "Sign in to open a team recording. You’ll need access to its workspace."
      }
      eyebrow="Team access"
      footer="No account yet? Ask a workspace admin to send you an invitation from the Members page."
      title="Sign in to Screenly"
    >
      <LoginForm destination={destination} />
    </AuthShell>
  );
}
