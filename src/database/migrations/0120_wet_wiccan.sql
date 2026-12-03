ALTER TABLE "changelogs" ADD COLUMN "desktopRustVersion" text;--> statement-breakpoint
CREATE INDEX "changelog_desktop_rust_version_idx" ON "changelogs" USING btree ("desktopRustVersion");