-- P1-11 additive, existing data untouched. No provider calls.
ALTER TABLE app_mail_outbox ADD COLUMN IF NOT EXISTS manual_cycles integer NOT NULL DEFAULT 0 CHECK (manual_cycles BETWEEN 0 AND 2);
ALTER TABLE app_mail_outbox ADD COLUMN IF NOT EXISTS cycle_attempt_count integer;
UPDATE app_mail_outbox SET cycle_attempt_count=attempt_count WHERE cycle_attempt_count IS NULL;
ALTER TABLE app_mail_outbox ALTER COLUMN cycle_attempt_count SET DEFAULT 0;
ALTER TABLE app_mail_outbox ALTER COLUMN cycle_attempt_count SET NOT NULL;
ALTER TABLE app_mail_outbox ADD COLUMN IF NOT EXISTS parent_outbox_id bigint REFERENCES app_mail_outbox(id) ON DELETE RESTRICT;
ALTER TABLE app_mail_outbox ADD COLUMN IF NOT EXISTS root_outbox_id bigint REFERENCES app_mail_outbox(id) ON DELETE RESTRICT;
ALTER TABLE app_mail_outbox ADD COLUMN IF NOT EXISTS business_ref text;
ALTER TABLE app_mail_outbox ADD COLUMN IF NOT EXISTS business_snapshot text;
ALTER TABLE app_mail_outbox ADD COLUMN IF NOT EXISTS template_revision bigint;
ALTER TABLE app_mail_outbox ADD COLUMN IF NOT EXISTS design_revision bigint;
ALTER TABLE app_mail_outbox ADD COLUMN IF NOT EXISTS delivery_confirmation text NOT NULL DEFAULT 'unconfirmed' CHECK (delivery_confirmation IN ('unconfirmed','delivered','bounced','blocked'));
ALTER TABLE app_mail_delivery_attempts ADD COLUMN IF NOT EXISTS http_status integer CHECK (http_status BETWEEN 100 AND 599);
ALTER TABLE app_mail_delivery_attempts ADD COLUMN IF NOT EXISTS diagnostic_stage text;
ALTER TABLE app_mail_delivery_attempts ADD COLUMN IF NOT EXISTS provider_code text;
ALTER TABLE app_mail_delivery_attempts ADD COLUMN IF NOT EXISTS retry_after_seconds integer;
CREATE INDEX IF NOT EXISTS app_mail_outbox_root_idx ON app_mail_outbox(root_outbox_id);
CREATE TABLE IF NOT EXISTS app_mail_p111_policy (
 singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
 resend_limit integer NOT NULL DEFAULT 1 CHECK (resend_limit >= 0),
 hold boolean NOT NULL DEFAULT false,
 hold_code text,
 last_tick_at timestamptz,
 last_tick_code text
);
INSERT INTO app_mail_p111_policy(singleton) VALUES(true) ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS app_mail_p111_actions (
 id bigserial PRIMARY KEY,
 operator_id text NOT NULL,
 action text NOT NULL,
 original_id bigint REFERENCES app_mail_outbox(id) ON DELETE RESTRICT,
 result_id bigint REFERENCES app_mail_outbox(id) ON DELETE RESTRICT,
 request_key uuid UNIQUE,
 reason text,
 before_value integer,
 after_value integer,
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS app_mail_p111_enqueue_errors (
 id bigserial PRIMARY KEY,
 event_key text NOT NULL,
 business_ref text,
 safe_code text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now()
);

-- A fresh signed proof is consumed for every protected original-body read.
ALTER TABLE app_mail_p111_actions ADD COLUMN IF NOT EXISTS verification_digest text;
CREATE UNIQUE INDEX IF NOT EXISTS app_mail_p111_body_proof_uidx ON app_mail_p111_actions(verification_digest) WHERE verification_digest IS NOT NULL;
