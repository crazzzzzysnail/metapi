ALTER TABLE `checkin_logs` ADD COLUMN `preset_id` TEXT;
ALTER TABLE `checkin_logs` ADD COLUMN `reward_kind` TEXT;
ALTER TABLE `checkin_logs` ADD COLUMN `verification_state` TEXT;
ALTER TABLE `sites` ADD COLUMN `custom_headers_override_request_headers` BOOLEAN DEFAULT false;
ALTER TABLE `sites` ADD COLUMN `max_concurrency` INT NOT NULL DEFAULT 0;
ALTER TABLE `sites` ADD COLUMN `checkin_preset` VARCHAR(191) NOT NULL DEFAULT 'auto';
ALTER TABLE `sites` ADD COLUMN `checkin_detection` TEXT;
