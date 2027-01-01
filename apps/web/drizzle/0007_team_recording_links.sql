ALTER TABLE "videos" ADD COLUMN "public_slug" varchar(16);--> statement-breakpoint
-- Keep existing shared URLs working. Separate the team URL so a later revocation
-- retires the original URL completely. Never infer ownership from a display name.
UPDATE "videos"
SET "public_slug" = "slug",
    "slug" = substr(replace(gen_random_uuid()::text, '-', ''), 1, 16);
--> statement-breakpoint
-- Older device uploads used the token's device label as public attribution.
UPDATE "videos" v SET "recorder_name" = 'Screenly user'
WHERE EXISTS (
  SELECT 1 FROM "recorder_tokens" t
  WHERE t."workspace_id" = v."workspace_id" AND t."name" = v."recorder_name"
);
--> statement-breakpoint
CREATE UNIQUE INDEX "videos_public_slug_unique" ON "videos" USING btree ("public_slug");