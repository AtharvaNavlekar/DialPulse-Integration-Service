CREATE TABLE "integration_delivery_attempts" (
	"id" serial PRIMARY KEY NOT NULL,
	"tenant_id" integer NOT NULL,
	"connection_id" integer,
	"provider_id" text NOT NULL,
	"contract_version" text DEFAULT '1.0' NOT NULL,
	"capability" text NOT NULL,
	"direction" text DEFAULT 'outbound' NOT NULL,
	"event_id" text,
	"correlation_id" text,
	"idempotency_key" text,
	"attempt_number" integer DEFAULT 1 NOT NULL,
	"status" text NOT NULL,
	"http_status" integer,
	"latency_ms" integer,
	"error_code" text,
	"sanitized_error" text,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chk_int_delivery_direction" CHECK ("integration_delivery_attempts"."direction" IN ('outbound', 'inbound', 'health_check')),
	CONSTRAINT "chk_int_delivery_status" CHECK ("integration_delivery_attempts"."status" IN ('succeeded', 'failed', 'retryable_failed', 'blocked'))
);
--> statement-breakpoint
ALTER TABLE "integration_connections" ADD COLUMN "auth_status" text DEFAULT 'unverified' NOT NULL;--> statement-breakpoint
ALTER TABLE "integration_connections" ADD COLUMN "contract_version" text DEFAULT '1.0' NOT NULL;--> statement-breakpoint
ALTER TABLE "integration_connections" ADD COLUMN "credential_version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "integration_connections" ADD COLUMN "previous_secret_ref" jsonb;--> statement-breakpoint
ALTER TABLE "integration_connections" ADD COLUMN "previous_secret_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "integration_connections" ADD COLUMN "rotated_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "integration_connections" ADD COLUMN "rotated_by_uid" text;--> statement-breakpoint
ALTER TABLE "integration_connections" ADD COLUMN "last_checked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "integration_connections" ADD COLUMN "last_delivery_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "integration_connections" ADD COLUMN "last_failure_code" text;--> statement-breakpoint
ALTER TABLE "integration_connections" ADD COLUMN "failure_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "integration_delivery_attempts" ADD CONSTRAINT "integration_delivery_attempts_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "integration_delivery_attempts" ADD CONSTRAINT "integration_delivery_attempts_connection_id_integration_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."integration_connections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_int_delivery_tenant_created" ON "integration_delivery_attempts" USING btree ("tenant_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_int_delivery_conn_created" ON "integration_delivery_attempts" USING btree ("connection_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_int_delivery_provider_status" ON "integration_delivery_attempts" USING btree ("provider_id","status");