CREATE FUNCTION "queue_deleted_message_files"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	INSERT INTO "storage_deletions" ("folderId", "targetType", "targetId")
	SELECT DISTINCT ON (files.folder) files.folder, 'message', files.id
	FROM (
		SELECT removed.id, substring(attachment.value->>'url' from '/attachments/([0-9]{1,19})/[^/?#]+$') AS folder
		FROM deleted_rows removed
		CROSS JOIN LATERAL jsonb_array_elements(
			CASE WHEN jsonb_typeof(removed.attachments) = 'array' THEN removed.attachments ELSE '[]'::jsonb END
		) AS attachment(value)
		UNION ALL
		SELECT removed.id, removed.id::text
		FROM deleted_rows removed
		WHERE EXISTS (
			SELECT 1
			FROM jsonb_array_elements(
				CASE WHEN jsonb_typeof(removed.embeds) = 'array' THEN removed.embeds ELSE '[]'::jsonb END
			) AS embed(value)
			WHERE embed.value->>'type' = 'gifv'
			AND position('/attachments/' || removed.id || '/' IN embed.value->>'url') > 0
		)
	) files
	WHERE files.folder IS NOT NULL
	ON CONFLICT DO NOTHING;
	RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION "queue_deleted_post_files"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	INSERT INTO "storage_deletions" ("folderId", "targetType", "targetId")
	SELECT removed.id::text, 'post', removed.id
	FROM deleted_rows removed
	WHERE removed.attachments <> '[]'::jsonb
	OR EXISTS (
		SELECT 1
		FROM jsonb_array_elements(
			CASE WHEN jsonb_typeof(removed.embeds) = 'array' THEN removed.embeds ELSE '[]'::jsonb END
		) AS embed(value)
		WHERE embed.value->>'type' = 'gifv'
		AND position('/attachments/' || removed.id || '/' IN embed.value->>'url') > 0
	)
	ON CONFLICT DO NOTHING;
	RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION "queue_deleted_scheduled_message_files"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	INSERT INTO "storage_deletions" ("folderId", "targetType", "targetId")
	SELECT removed.id::text, 'scheduled_message', removed.id
	FROM deleted_rows removed
	WHERE removed.status = 'pending'
	AND removed.attachments <> '[]'::jsonb
	ON CONFLICT DO NOTHING;
	RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "messages_queue_deleted_files" AFTER DELETE ON "messages" REFERENCING OLD TABLE AS deleted_rows FOR EACH STATEMENT EXECUTE FUNCTION "queue_deleted_message_files"();--> statement-breakpoint
CREATE TRIGGER "posts_queue_deleted_files" AFTER DELETE ON "posts" REFERENCING OLD TABLE AS deleted_rows FOR EACH STATEMENT EXECUTE FUNCTION "queue_deleted_post_files"();--> statement-breakpoint
CREATE TRIGGER "scheduled_messages_queue_deleted_files" AFTER DELETE ON "scheduled_messages" REFERENCING OLD TABLE AS deleted_rows FOR EACH STATEMENT EXECUTE FUNCTION "queue_deleted_scheduled_message_files"();
