ALTER TABLE "bridge_minecraft_servers" ADD COLUMN "inventorySync" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "bridge_minecraft_servers" ADD COLUMN "remoteModeration" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "bridge_minecraft_servers" ADD COLUMN "banCommand" text DEFAULT 'ban {name} {reason}' NOT NULL;--> statement-breakpoint
ALTER TABLE "bridge_minecraft_servers" ADD COLUMN "unbanCommand" text DEFAULT 'pardon {name}' NOT NULL;