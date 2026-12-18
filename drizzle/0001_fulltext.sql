-- Hand-authored full-text migration (design §7.4 / R7.4).
-- Adds GENERATED ALWAYS tsvector columns over the searchable text of each
-- table, plus a GIN index on each, so the `history` intent can run a Postgres
-- full-text search over tasks (title + notes), messages (body), and notes
-- (text). Drizzle does not express these generated columns, so they live here.

ALTER TABLE "tasks" ADD COLUMN "search" tsvector
	GENERATED ALWAYS AS (
		to_tsvector('english', coalesce("title", '') || ' ' || coalesce("notes", ''))
	) STORED;
--> statement-breakpoint
CREATE INDEX "tasks_search_idx" ON "tasks" USING gin ("search");--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "search" tsvector
	GENERATED ALWAYS AS (
		to_tsvector('english', coalesce("body", ''))
	) STORED;
--> statement-breakpoint
CREATE INDEX "messages_search_idx" ON "messages" USING gin ("search");--> statement-breakpoint
ALTER TABLE "notes" ADD COLUMN "search" tsvector
	GENERATED ALWAYS AS (
		to_tsvector('english', coalesce("text", ''))
	) STORED;
--> statement-breakpoint
CREATE INDEX "notes_search_idx" ON "notes" USING gin ("search");
