import Link from "next/link";
import { redirect } from "next/navigation";
import { Suspense } from "react";

import { AppHeader } from "@/components/layout/app-header";
import { LibraryToolbar } from "@/components/library/library-toolbar";
import { VideoCard } from "@/components/library/video-card";
import { VideoGridSkeleton } from "@/components/library/video-grid-skeleton";
import { ButtonLink } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { FilmIcon, SearchIcon, UsersIcon } from "@/components/ui/icons";
import { canManageWorkspace, listUserWorkspaces } from "@/features/auth/users";
import { canManageRecording } from "@/features/videos/access";
import type { WorkspaceRole } from "@/db/schema";
import {
  isLibrarySort,
  listLibraryVideos,
  type LibrarySort,
} from "@/features/videos/library-service";
import { libraryHref } from "@/lib/library-url";
import { getCookieSessionAuth } from "@/lib/session";

export const dynamic = "force-dynamic";

export default async function LibraryPage({
  searchParams,
}: {
  searchParams: Promise<{
    q?: string | string[];
    mine?: string | string[];
    sort?: string | string[];
    page?: string;
  }>;
}) {
  const authentication = await getCookieSessionAuth();
  if (!authentication) {
    redirect("/login");
  }

  const {
    q: rawQuery,
    mine: rawMine,
    sort: rawSort,
    page: rawPage,
  } = await searchParams;
  const query = typeof rawQuery === "string" ? rawQuery.slice(0, 120) : "";
  const mineOnly = rawMine === "1";
  const page = rawPage && /^[1-9]\d{0,5}$/.test(rawPage) ? Number(rawPage) : 1;
  const sort: LibrarySort = isLibrarySort(rawSort) ? rawSort : "newest";
  const workspaces = await listUserWorkspaces(authentication.user.id);
  const canManage = canManageWorkspace(authentication.workspace.role);

  return (
    <>
      <AppHeader
        active="library"
        activeWorkspace={authentication.workspace}
        canManage={canManage}
        user={authentication.user}
        workspaces={workspaces}
      />

      <main className="shell shell--wide page-shell" id="main">
        <header className="page-head">
          <div>
            <h1 className="page-head__title">Team recordings</h1>
            <p className="page-head__description">
              Recordings in {authentication.workspace.name} start team-only.
              Creators and admins can create or revoke public links from the
              recording menu.
            </p>
          </div>
          {canManage ? (
            <div className="page-head__actions">
              <ButtonLink href="/library/members" variant="secondary">
                <UsersIcon size={16} />
                Invite teammates
              </ButtonLink>
            </div>
          ) : null}
        </header>

        <LibraryToolbar mineOnly={mineOnly} query={query} sort={sort} />

        {/*
          The grid streams inside its own Suspense boundary so the header and
          toolbar are interactive while the query and thumbnail URLs resolve.
          `key` restarts the boundary whenever the query changes.
        */}
        <Suspense
          fallback={<VideoGridSkeleton />}
          key={`${query}|${mineOnly}|${sort}|${page}`}
        >
          <VideoGrid
            currentUserId={authentication.user.id}
            role={authentication.workspace.role}
            page={page}
            mineOnly={mineOnly}
            query={query}
            sort={sort}
            workspaceId={authentication.workspace.id}
          />
        </Suspense>
      </main>
    </>
  );
}

async function VideoGrid({
  workspaceId,
  currentUserId,
  role,
  page,
  query,
  mineOnly,
  sort,
}: {
  workspaceId: string;
  currentUserId: string;
  role: WorkspaceRole;
  page: number;
  query: string;
  mineOnly: boolean;
  sort: LibrarySort;
}) {
  const { items: videos, hasMore } = await listLibraryVideos(
    workspaceId,
    query,
    mineOnly ? currentUserId : undefined,
    sort,
    page,
  );

  const pageHref = (number: number) =>
    libraryHref({ query, mine: mineOnly, sort, page: number });
  if (!videos.length && page > 1) redirect(pageHref(1));
  if (videos.length === 0) {
    return (
      <EmptyState
        actions={
          query || mineOnly ? (
            <ButtonLink href={libraryHref({})} variant="secondary">
              {query ? "Clear search" : "Show all recordings"}
            </ButtonLink>
          ) : (
            <ButtonLink href="/download" variant="primary">
              Get the desktop recorder
            </ButtonLink>
          )
        }
        description={
          query
            ? "Try a different title, or clear the search to see everything."
            : mineOnly
              ? "Recordings you upload from the desktop app while signed in appear here."
              : "Record something with the desktop app and it will show up here the moment the upload starts."
        }
        icon={query ? <SearchIcon size={20} /> : <FilmIcon size={20} />}
        title={
          query
            ? `No recordings match “${query}”`
            : mineOnly
              ? "You haven’t recorded anything yet"
              : "No recordings yet"
        }
      />
    );
  }

  return (
    <>
      <section aria-label="Recordings" className="video-grid">
        {videos.map((video, index) => (
          <VideoCard
            currentUserId={currentUserId}
            canManage={canManageRecording(
              role,
              currentUserId,
              video.ownerUserId,
            )}
            key={video.id}
            // The first row is above the fold on every breakpoint, so it loads
            // eagerly; lazy-loading it delayed the largest contentful paint.
            priority={index < 4}
            video={video}
          />
        ))}
      </section>
      {page > 1 || hasMore ? (
        <nav className="library-note" aria-label="Recording pages">
          {page > 1 && <Link href={pageHref(page - 1)}>Previous</Link>} Page{" "}
          {page} {hasMore && <Link href={pageHref(page + 1)}>Next</Link>}
        </nav>
      ) : null}
    </>
  );
}
