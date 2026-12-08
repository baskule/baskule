CREATE TABLE `account` (
	`id` text PRIMARY KEY NOT NULL,
	`account_id` text NOT NULL,
	`provider_id` text NOT NULL,
	`user_id` text NOT NULL,
	`access_token` text,
	`refresh_token` text,
	`id_token` text,
	`access_token_expires_at` integer,
	`refresh_token_expires_at` integer,
	`scope` text,
	`password` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);--> statement-breakpoint
CREATE INDEX `account_userId_idx` ON `account` (`user_id`);--> statement-breakpoint
CREATE TABLE `session` (
	`id` text PRIMARY KEY NOT NULL,
	`expires_at` integer NOT NULL,
	`token` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`ip_address` text,
	`user_agent` text,
	`user_id` text NOT NULL,
	`impersonated_by` text,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);--> statement-breakpoint
CREATE UNIQUE INDEX `session_token_unique` ON `session` (`token`);--> statement-breakpoint
CREATE INDEX `session_userId_idx` ON `session` (`user_id`);--> statement-breakpoint
CREATE TABLE `user` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`email` text NOT NULL,
	`email_verified` integer DEFAULT false NOT NULL,
	`image` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`role` text,
	`banned` integer DEFAULT false,
	`ban_reason` text,
	`ban_expires` integer
);--> statement-breakpoint
CREATE UNIQUE INDEX `user_email_unique` ON `user` (`email`);--> statement-breakpoint
CREATE TABLE `verification` (
	`id` text PRIMARY KEY NOT NULL,
	`identifier` text NOT NULL,
	`value` text NOT NULL,
	`expires_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);--> statement-breakpoint
CREATE INDEX `verification_identifier_idx` ON `verification` (`identifier`);--> statement-breakpoint
CREATE TABLE `invitation` (
	`id` text PRIMARY KEY NOT NULL,
	`token_hash` text NOT NULL,
	`email` text NOT NULL,
	`role` text DEFAULT 'member' NOT NULL,
	`spaces` text DEFAULT '[]' NOT NULL,
	`created_by` text,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`accepted_at` integer,
	`accepted_user_id` text,
	`revoked_at` integer,
	FOREIGN KEY (`created_by`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null
);--> statement-breakpoint
CREATE UNIQUE INDEX `invitation_token_hash_unique` ON `invitation` (`token_hash`);--> statement-breakpoint
CREATE INDEX `invitation_email_idx` ON `invitation` (`email`);--> statement-breakpoint
CREATE TABLE `kv` (
	`key` text PRIMARY KEY NOT NULL,
	`value` text NOT NULL
);--> statement-breakpoint
CREATE TABLE `organization` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`created_at` integer NOT NULL
);--> statement-breakpoint
CREATE TABLE `space` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`kind` text NOT NULL,
	`name` text NOT NULL,
	`personal_user_id` text,
	`created_by` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`personal_user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`created_by`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "space_kind_ck" CHECK("space"."kind" in ('personal','team')),
	CONSTRAINT "space_personal_ck" CHECK(("space"."kind" = 'personal') = ("space"."personal_user_id" is not null))
);--> statement-breakpoint
CREATE UNIQUE INDEX `space_personal_user_id_unique` ON `space` (`personal_user_id`);--> statement-breakpoint
CREATE INDEX `space_org_idx` ON `space` (`organization_id`);--> statement-breakpoint
CREATE TABLE `space_member` (
	`space_id` text NOT NULL,
	`user_id` text NOT NULL,
	`role` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`space_id`, `user_id`),
	FOREIGN KEY (`space_id`) REFERENCES `space`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "space_member_role_ck" CHECK("space_member"."role" in ('owner','member'))
);--> statement-breakpoint
CREATE INDEX `space_member_user_idx` ON `space_member` (`user_id`);--> statement-breakpoint
CREATE TABLE `space_runtime` (
	`space_id` text PRIMARY KEY NOT NULL,
	`status` text NOT NULL,
	`checked_at` integer NOT NULL,
	FOREIGN KEY (`space_id`) REFERENCES `space`(`id`) ON UPDATE no action ON DELETE cascade
);--> statement-breakpoint
CREATE TABLE `user_profile` (
	`user_id` text PRIMARY KEY NOT NULL,
	`first_sign_in_at` integer,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);--> statement-breakpoint
CREATE TABLE `push_device` (
  `id` text PRIMARY KEY NOT NULL,
  `user_id` text NOT NULL REFERENCES `user`(`id`) ON DELETE CASCADE,
  `session_id` text NOT NULL REFERENCES `session`(`id`) ON DELETE CASCADE,
  `token_key` text NOT NULL,
  `token_version` text NOT NULL,
  `registration` text NOT NULL
);--> statement-breakpoint
CREATE INDEX `push_device_user_idx` ON `push_device` (`user_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `push_device_token_key_unique` ON `push_device` (`token_key`);--> statement-breakpoint
CREATE TABLE `push_receipt` (
  `space_id` text NOT NULL REFERENCES `space`(`id`) ON DELETE CASCADE,
  `event_id` text NOT NULL,
  `device_id` text NOT NULL REFERENCES `push_device`(`id`) ON DELETE CASCADE,
  `token_version` text NOT NULL,
  `expires_at` integer NOT NULL,
  PRIMARY KEY (`space_id`, `event_id`, `device_id`, `token_version`)
);--> statement-breakpoint
CREATE TRIGGER `space_member_personal_ins` BEFORE INSERT ON `space_member`
WHEN EXISTS (SELECT 1 FROM `space` s WHERE s.`id` = NEW.`space_id` AND s.`kind` = 'personal'
             AND (s.`personal_user_id` IS NOT NEW.`user_id` OR NEW.`role` <> 'owner'))
BEGIN SELECT RAISE(ABORT, 'personal space: only its owner can be a member'); END;--> statement-breakpoint
CREATE TRIGGER `space_member_personal_upd` BEFORE UPDATE ON `space_member`
WHEN EXISTS (SELECT 1 FROM `space` s WHERE s.`id` = NEW.`space_id` AND s.`kind` = 'personal'
             AND (s.`personal_user_id` IS NOT NEW.`user_id` OR NEW.`role` <> 'owner'))
BEGIN SELECT RAISE(ABORT, 'personal space: only its owner can be a member'); END;--> statement-breakpoint
CREATE TRIGGER `space_kind_immutable` BEFORE UPDATE OF `kind`, `personal_user_id` ON `space`
WHEN OLD.`kind` IS NOT NEW.`kind` OR OLD.`personal_user_id` IS NOT NEW.`personal_user_id`
BEGIN SELECT RAISE(ABORT, 'space kind and personal owner are immutable'); END;--> statement-breakpoint
CREATE TABLE `usage_daily` (
	`date` text NOT NULL,
	`user_id` text NOT NULL,
	`provider` text NOT NULL,
	`model` text NOT NULL,
	`space_id` text NOT NULL,
	`tokens` integer NOT NULL,
	`cost_usd` real NOT NULL,
	`turns` integer NOT NULL,
	PRIMARY KEY(`date`, `user_id`, `provider`, `model`, `space_id`)
);--> statement-breakpoint
CREATE INDEX `usage_daily_user_date_idx` ON `usage_daily` (`user_id`,`date`);--> statement-breakpoint
CREATE TABLE `usage_record` (
	`space_id` text NOT NULL,
	`message_id` text NOT NULL,
	`occurred_at` integer NOT NULL,
	`record` text NOT NULL,
	PRIMARY KEY(`space_id`, `message_id`)
);--> statement-breakpoint
CREATE INDEX `usage_record_time_idx` ON `usage_record` (`occurred_at`);--> statement-breakpoint
CREATE TABLE `usage_turn` (
	`space_id` text NOT NULL,
	`turn_id` text NOT NULL,
	`user_id` text NOT NULL,
	`chat_id` text NOT NULL,
	`date` text NOT NULL,
	PRIMARY KEY(`space_id`, `turn_id`)
);--> statement-breakpoint
CREATE INDEX `usage_turn_date_idx` ON `usage_turn` (`date`);--> statement-breakpoint
CREATE TABLE `permission_group` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`builtin` text,
	`can_create_spaces` integer DEFAULT false NOT NULL
);--> statement-breakpoint
CREATE UNIQUE INDEX `permission_group_name_unique` ON `permission_group` (`name`);--> statement-breakpoint
CREATE UNIQUE INDEX `permission_group_builtin_unique` ON `permission_group` (`builtin`);--> statement-breakpoint
CREATE TABLE `group_member` (
	`group_id` text NOT NULL,
	`user_id` text NOT NULL,
	PRIMARY KEY(`group_id`, `user_id`),
	FOREIGN KEY (`group_id`) REFERENCES `permission_group`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);--> statement-breakpoint
CREATE INDEX `group_member_user_idx` ON `group_member` (`user_id`);--> statement-breakpoint
CREATE TABLE `plugin` (
	`id` text PRIMARY KEY NOT NULL,
	`definition` text NOT NULL,
	`skill_files` text NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`access_everyone` integer DEFAULT true NOT NULL,
	`installed_at` integer NOT NULL,
	`installed_by` text,
	FOREIGN KEY (`installed_by`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null
);--> statement-breakpoint
CREATE TABLE `group_plugin` (
	`group_id` text NOT NULL,
	`plugin_id` text NOT NULL,
	PRIMARY KEY(`group_id`, `plugin_id`),
	FOREIGN KEY (`group_id`) REFERENCES `permission_group`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`plugin_id`) REFERENCES `plugin`(`id`) ON UPDATE no action ON DELETE cascade
);--> statement-breakpoint
CREATE INDEX `group_plugin_plugin_idx` ON `group_plugin` (`plugin_id`);--> statement-breakpoint
CREATE TABLE `member_plugin` (
	`user_id` text NOT NULL,
	`plugin_id` text NOT NULL,
	`on` integer NOT NULL,
	PRIMARY KEY(`user_id`, `plugin_id`),
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`plugin_id`) REFERENCES `plugin`(`id`) ON UPDATE no action ON DELETE cascade
);--> statement-breakpoint
CREATE TABLE `oauth_client` (
	`issuer` text PRIMARY KEY NOT NULL,
	`data` text NOT NULL
);--> statement-breakpoint
CREATE TABLE `plugin_connection` (
	`user_id` text NOT NULL,
	`plugin_id` text NOT NULL,
	`server_id` text NOT NULL,
	`data` text NOT NULL,
	`account` text,
	`connected_at` integer NOT NULL,
	`state` text DEFAULT 'connected' NOT NULL,
	PRIMARY KEY(`user_id`, `plugin_id`, `server_id`),
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`plugin_id`) REFERENCES `plugin`(`id`) ON UPDATE no action ON DELETE cascade
);--> statement-breakpoint
CREATE INDEX `plugin_connection_plugin_idx` ON `plugin_connection` (`plugin_id`);--> statement-breakpoint
CREATE TABLE `plugin_oauth_state` (
	`state_hash` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`plugin_id` text NOT NULL,
	`server_id` text NOT NULL,
	`data` text NOT NULL,
	`consumed` integer DEFAULT 0 NOT NULL,
	`expires_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`plugin_id`) REFERENCES `plugin`(`id`) ON UPDATE no action ON DELETE cascade
);--> statement-breakpoint
CREATE INDEX `plugin_oauth_state_expiry_idx` ON `plugin_oauth_state` (`expires_at`);--> statement-breakpoint
CREATE TABLE `plugin_provider` (
	`provider` text PRIMARY KEY NOT NULL,
	`data` text NOT NULL
);--> statement-breakpoint
CREATE TABLE `plugin_value` (
	`plugin_id` text NOT NULL,
	`server_id` text NOT NULL,
	`data` text NOT NULL,
	PRIMARY KEY(`plugin_id`, `server_id`),
	FOREIGN KEY (`plugin_id`) REFERENCES `plugin`(`id`) ON UPDATE no action ON DELETE cascade
);
