CREATE TABLE "user_experiment_choices" (
  "id" SERIAL NOT NULL,
  "external_id" UUID NOT NULL,
  "user_id" INTEGER NOT NULL,
  "experiment_id" VARCHAR(64) NOT NULL,
  "enabled" BOOLEAN NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "user_experiment_choices_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "user_experiment_choices_experiment_id_check" CHECK ("experiment_id" ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
  CONSTRAINT "user_experiment_choices_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "user_experiment_choices_external_id_key" ON "user_experiment_choices"("external_id");
CREATE UNIQUE INDEX "user_experiment_choices_user_id_experiment_id_key" ON "user_experiment_choices"("user_id", "experiment_id");
