CREATE TABLE "attempts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"delivery_id" uuid NOT NULL,
	"attempt_number" integer NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"duration_ms" integer,
	"status_code" smallint,
	"response_headers" jsonb,
	"response_body" "bytea",
	"response_body_truncated" boolean DEFAULT false NOT NULL,
	"error" text,
	CONSTRAINT "attempts_attempt_number_positive" CHECK ("attempts"."attempt_number" >= 1),
	CONSTRAINT "attempts_duration_non_negative" CHECK ("attempts"."duration_ms" IS NULL OR "attempts"."duration_ms" >= 0),
	CONSTRAINT "attempts_status_code_valid" CHECK ("attempts"."status_code" IS NULL OR ("attempts"."status_code" >= 100 AND "attempts"."status_code" <= 599)),
	CONSTRAINT "attempts_response_body_bounded" CHECK ("attempts"."response_body" IS NULL OR octet_length("attempts"."response_body") <= 65536)
);
--> statement-breakpoint
CREATE TABLE "deliveries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"event_id" varchar(26) NOT NULL,
	"destination_id" uuid NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone,
	"lease_expires_at" timestamp with time zone,
	"lease_owner" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	"replayed_from" uuid,
	CONSTRAINT "deliveries_status_valid" CHECK ("deliveries"."status" IN ('pending', 'in_flight', 'succeeded', 'failed', 'dead', 'paused')),
	CONSTRAINT "deliveries_attempt_count_non_negative" CHECK ("deliveries"."attempt_count" >= 0),
	CONSTRAINT "deliveries_succeeded_has_completed_at" CHECK ("deliveries"."status" <> 'succeeded' OR "deliveries"."completed_at" IS NOT NULL),
	CONSTRAINT "deliveries_pending_has_next_attempt_at" CHECK ("deliveries"."status" <> 'pending' OR "deliveries"."next_attempt_at" IS NOT NULL),
	CONSTRAINT "deliveries_in_flight_has_lease" CHECK ("deliveries"."status" <> 'in_flight' OR ("deliveries"."lease_owner" IS NOT NULL AND "deliveries"."lease_expires_at" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "destinations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"source_id" uuid,
	"name" text NOT NULL,
	"type" text DEFAULT 'http' NOT NULL,
	"url" text NOT NULL,
	"signing_secret_ciphertext" text NOT NULL,
	"max_concurrency" integer DEFAULT 5 NOT NULL,
	"rate_limit_rps" integer,
	"retry_policy" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"circuit_state" text DEFAULT 'closed' NOT NULL,
	"circuit_opened_at" timestamp with time zone,
	"disabled_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "destinations_max_concurrency_positive" CHECK ("destinations"."max_concurrency" > 0),
	CONSTRAINT "destinations_rate_limit_rps_positive" CHECK ("destinations"."rate_limit_rps" IS NULL OR "destinations"."rate_limit_rps" > 0),
	CONSTRAINT "destinations_circuit_state_valid" CHECK ("destinations"."circuit_state" IN ('closed', 'open', 'half_open'))
);
--> statement-breakpoint
CREATE TABLE "events" (
	"id" varchar(26) PRIMARY KEY NOT NULL,
	"project_id" uuid NOT NULL,
	"source_id" uuid NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"method" text NOT NULL,
	"headers" jsonb NOT NULL,
	"body" "bytea" NOT NULL,
	"body_size" integer NOT NULL,
	"content_type" text,
	"signature_valid" boolean NOT NULL,
	"dedup_key" text,
	"parsed" jsonb,
	CONSTRAINT "events_id_is_ulid_length" CHECK (char_length("events"."id") = 26),
	CONSTRAINT "events_body_size_non_negative" CHECK ("events"."body_size" >= 0)
);
--> statement-breakpoint
CREATE TABLE "projects" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sources" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"name" text NOT NULL,
	"provider" text NOT NULL,
	"signing_secret_ciphertext" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "attempts" ADD CONSTRAINT "attempts_delivery_id_deliveries_id_fk" FOREIGN KEY ("delivery_id") REFERENCES "public"."deliveries"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deliveries" ADD CONSTRAINT "deliveries_event_id_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."events"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deliveries" ADD CONSTRAINT "deliveries_destination_id_destinations_id_fk" FOREIGN KEY ("destination_id") REFERENCES "public"."destinations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deliveries" ADD CONSTRAINT "deliveries_replayed_from_deliveries_id_fk" FOREIGN KEY ("replayed_from") REFERENCES "public"."deliveries"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "destinations" ADD CONSTRAINT "destinations_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "destinations" ADD CONSTRAINT "destinations_source_id_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."sources"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "events_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "events_source_id_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."sources"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sources" ADD CONSTRAINT "sources_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "attempts_delivery_attempt_number_unique" ON "attempts" USING btree ("delivery_id","attempt_number");--> statement-breakpoint
CREATE INDEX "deliveries_replayed_from_fk" ON "deliveries" USING btree ("replayed_from") WHERE "deliveries"."replayed_from" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "deliveries_pending_schedulable_idx" ON "deliveries" USING btree ("next_attempt_at") WHERE "deliveries"."status" = 'pending';--> statement-breakpoint
CREATE INDEX "deliveries_destination_created_at_idx" ON "deliveries" USING btree ("destination_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "events_source_dedup_key_unique" ON "events" USING btree ("source_id","dedup_key") WHERE "events"."dedup_key" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "events_project_received_at_idx" ON "events" USING btree ("project_id","received_at");