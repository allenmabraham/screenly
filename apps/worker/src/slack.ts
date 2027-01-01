import type {
  PendingSlackUnfurl,
  SlackVideo,
  VideoRepository,
} from "./database.js";

const MAXIMUM_ATTEMPTS = 3;

type SlackRepository = Pick<
  VideoRepository,
  | "getSlackVideo"
  | "listPendingSlackUnfurls"
  | "nextFailedSlackUnfurl"
  | "markSlackUnfurlAttempt"
  | "markSlackUnfurlDelivered"
  | "markSlackUnfurlFailed"
>;

export class SlackNotifier {
  constructor(
    private readonly repository: SlackRepository,
    private readonly appUrl: string,
    private readonly botToken: string,
    private readonly request = fetch,
  ) {}

  async retryOneFailedUnfurl() {
    const target = await this.repository.nextFailedSlackUnfurl(new URL(this.appUrl).origin);
    if (!target) return;
    const video = await this.repository.getSlackVideo(target.videoID);
    if (video) await this.deliver(video, target, true);
  }

  async refreshVideo(videoID: string) {
    const video = await this.repository.getSlackVideo(videoID);
    if (!video) {
      return;
    }

    const unfurls =
      await this.repository.listPendingSlackUnfurls(video.id);
    const failures: Error[] = [];

    for (const unfurl of unfurls) {
      try {
        await this.deliver(video, unfurl, false);
      } catch (error) {
        failures.push(
          error instanceof Error
            ? error
            : new Error("Unknown Slack unfurl failure"),
        );
      }
    }

    if (failures.length > 0) {
      throw new AggregateError(
        failures,
        `Could not refresh ${failures.length} Slack video unfurl(s).`,
      );
    }
  }

  private async deliver(
    video: SlackVideo,
    target: PendingSlackUnfurl,
    idleRetry: boolean,
  ) {
    if (!video.slug) return;
    const current = new URL(`/v/${encodeURIComponent(video.slug)}`, this.appUrl).href;
    if (target.sharedUrl !== current && target.sharedUrl !== `${current}/`) return;
    const content = buildUnfurl(video, target.sharedUrl, this.appUrl);
    const attempts = idleRetry ? 1 : MAXIMUM_ATTEMPTS;
    let lastError: Error | null = null;

    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      // A link can be revoked or rotated while waiting for Slack to retry.
      if (!await this.repository.markSlackUnfurlAttempt(target, video, idleRetry)) return;
      try {
        const response = await this.request("https://slack.com/api/chat.unfurl", {
          method: "POST",
          signal: AbortSignal.timeout(5_000),
          headers: {
            Authorization: `Bearer ${this.botToken}`,
            "Content-Type": "application/json; charset=utf-8",
          },
          body: JSON.stringify({
            ...(target.unfurlId && target.source
              ? {
                  unfurl_id: target.unfurlId,
                  source: target.source,
                }
              : {
                  channel: target.channelId,
                  ts: target.messageTs,
                }),
            unfurls: JSON.stringify({
              [target.sharedUrl]: content,
            }),
          }),
        });

        if (response.status === 429) {
          const retryAfter = Number(response.headers.get("retry-after") ?? "1");
          lastError = new Error("Slack rate limited the video unfurl.");
          if (attempt === attempts || retryAfter > 10) break;
          await sleep(Math.max(1, Number.isFinite(retryAfter) ? retryAfter : 1) * 1_000);
          continue;
        }

        const result = (await response.json().catch(() => null)) as {
          ok?: unknown;
          error?: unknown;
        } | null;
        if (response.ok && result?.ok === true) {
          return this.repository.markSlackUnfurlDelivered(target.id, video.status);
        }

        const errorCode =
          typeof result?.error === "string"
            ? result.error
            : `http_${response.status}`;
        lastError = new Error(
          `Slack could not refresh the video unfurl (${errorCode}).`,
        );
        if (
          response.status < 500 &&
          ![
            "internal_error",
            "request_timeout",
            "service_unavailable",
          ].includes(errorCode)
        ) {
          break;
        }
      } catch (error) {
        lastError =
          error instanceof Error
            ? error
            : new Error("Slack unfurl request failed.");
      }

      if (attempt < attempts) {
        await sleep(250 * 2 ** (attempt - 1));
      }
    }

    const failure = lastError ?? new Error("Slack unfurl request failed.");
    await this.repository.markSlackUnfurlFailed(target.id, failure);
    throw failure;
  }
}

function buildUnfurl(
  video: SlackVideo,
  sharedUrl: string,
  appUrl: string,
) {
  const title = truncate(video.title, 150);

  if (video.status === "failed") {
    return {
      blocks: [
        {
          type: "header",
          text: { type: "plain_text", text: title, emoji: true },
        },
        {
          type: "section",
          text: {
            type: "plain_text",
            text: "Video processing failed. Open Screenly for details.",
            emoji: true,
          },
        },
      ],
    };
  }

  return {
    blocks: [
      {
        type: "video",
        title: {
          type: "plain_text",
          text: title,
          emoji: true,
        },
        title_url: sharedUrl,
        description: {
          type: "plain_text",
          text: truncate(
            `Shared by ${video.recorderName} on Screenly`,
            200,
          ),
          emoji: true,
        },
        video_url: new URL(
          `/embed/v/${encodeURIComponent(video.slug)}`,
          appUrl,
        ).toString(),
        thumbnail_url: new URL(
          `/api/videos/${encodeURIComponent(video.slug)}/thumbnail`,
          appUrl,
        ).toString(),
        alt_text: truncate(`Play ${video.title}`, 200),
        provider_name: "Screenly",
      },
    ],
  };
}

function truncate(value: string, maximumLength: number) {
  const normalized = value.trim() || "Untitled recording";
  return normalized.length <= maximumLength
    ? normalized
    : `${normalized.slice(0, maximumLength - 1)}…`;
}

function sleep(milliseconds: number) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
