ALTER TABLE "events" ALTER COLUMN "signature_valid" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "sources" ALTER COLUMN "signing_secret_ciphertext" DROP NOT NULL;