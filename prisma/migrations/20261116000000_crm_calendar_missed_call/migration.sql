-- AlterTable
ALTER TABLE `Call` ADD COLUMN `contactId` VARCHAR(191) NULL;

-- CreateTable
CREATE TABLE `Contact` (
    `id` VARCHAR(191) NOT NULL,
    `orgId` VARCHAR(191) NOT NULL,
    `phone` VARCHAR(20) NULL,
    `email` VARCHAR(254) NULL,
    `name` VARCHAR(120) NULL,
    `notes` TEXT NULL,
    `lastCallAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `Contact_orgId_email_idx`(`orgId`, `email`),
    INDEX `Contact_orgId_lastCallAt_idx`(`orgId`, `lastCallAt`),
    UNIQUE INDEX `Contact_orgId_phone_key`(`orgId`, `phone`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `Lead` (
    `id` VARCHAR(191) NOT NULL,
    `orgId` VARCHAR(191) NOT NULL,
    `contactId` VARCHAR(191) NOT NULL,
    `stage` ENUM('NEW', 'CONTACTED', 'QUALIFIED', 'APPOINTMENT_BOOKED', 'WON', 'LOST') NOT NULL DEFAULT 'NEW',
    `temperature` ENUM('HOT', 'WARM', 'COLD', 'UNKNOWN') NOT NULL DEFAULT 'UNKNOWN',
    `intent` VARCHAR(300) NULL,
    `summary` TEXT NULL,
    `source` VARCHAR(40) NOT NULL DEFAULT 'voice_agent',
    `assignedToId` VARCHAR(191) NULL,
    `lastCallId` VARCHAR(191) NULL,
    `closedReason` VARCHAR(300) NULL,
    `lastActivityAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `Lead_orgId_stage_idx`(`orgId`, `stage`),
    INDEX `Lead_orgId_contactId_idx`(`orgId`, `contactId`),
    INDEX `Lead_orgId_lastActivityAt_idx`(`orgId`, `lastActivityAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `LeadActivity` (
    `id` VARCHAR(191) NOT NULL,
    `orgId` VARCHAR(191) NOT NULL,
    `leadId` VARCHAR(191) NOT NULL,
    `type` VARCHAR(40) NOT NULL,
    `callId` VARCHAR(191) NULL,
    `actorId` VARCHAR(191) NULL,
    `data` JSON NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `LeadActivity_leadId_createdAt_idx`(`leadId`, `createdAt`),
    INDEX `LeadActivity_orgId_callId_idx`(`orgId`, `callId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `Appointment` (
    `id` VARCHAR(191) NOT NULL,
    `orgId` VARCHAR(191) NOT NULL,
    `contactId` VARCHAR(191) NULL,
    `leadId` VARCHAR(191) NULL,
    `callId` VARCHAR(191) NULL,
    `provider` VARCHAR(40) NOT NULL DEFAULT 'google_calendar',
    `calendarId` VARCHAR(200) NOT NULL,
    `externalEventId` VARCHAR(200) NULL,
    `slotKey` VARCHAR(120) NULL,
    `startAt` DATETIME(3) NOT NULL,
    `endAt` DATETIME(3) NOT NULL,
    `status` ENUM('CONFIRMED', 'CANCELED') NOT NULL DEFAULT 'CONFIRMED',
    `name` VARCHAR(120) NOT NULL,
    `phone` VARCHAR(20) NULL,
    `email` VARCHAR(254) NULL,
    `notes` TEXT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `Appointment_orgId_startAt_idx`(`orgId`, `startAt`),
    INDEX `Appointment_orgId_status_idx`(`orgId`, `status`),
    UNIQUE INDEX `Appointment_orgId_slotKey_key`(`orgId`, `slotKey`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `MissedCallFollowUp` (
    `id` VARCHAR(191) NOT NULL,
    `orgId` VARCHAR(191) NOT NULL,
    `callId` VARCHAR(191) NOT NULL,
    `contactId` VARCHAR(191) NULL,
    `channel` VARCHAR(20) NOT NULL,
    `recipient` VARCHAR(254) NULL,
    `status` ENUM('PENDING', 'SENT', 'FAILED', 'SKIPPED') NOT NULL DEFAULT 'PENDING',
    `reason` VARCHAR(120) NULL,
    `subject` VARCHAR(300) NULL,
    `body` TEXT NULL,
    `bookingUrl` VARCHAR(500) NULL,
    `attempts` INTEGER NOT NULL DEFAULT 0,
    `sentAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `MissedCallFollowUp_orgId_createdAt_idx`(`orgId`, `createdAt`),
    INDEX `MissedCallFollowUp_contactId_status_createdAt_idx`(`contactId`, `status`, `createdAt`),
    UNIQUE INDEX `MissedCallFollowUp_callId_channel_key`(`callId`, `channel`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateIndex
CREATE INDEX `Call_contactId_idx` ON `Call`(`contactId`);

-- AddForeignKey
ALTER TABLE `Call` ADD CONSTRAINT `Call_contactId_fkey` FOREIGN KEY (`contactId`) REFERENCES `Contact`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Contact` ADD CONSTRAINT `Contact_orgId_fkey` FOREIGN KEY (`orgId`) REFERENCES `Organization`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Lead` ADD CONSTRAINT `Lead_orgId_fkey` FOREIGN KEY (`orgId`) REFERENCES `Organization`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Lead` ADD CONSTRAINT `Lead_contactId_fkey` FOREIGN KEY (`contactId`) REFERENCES `Contact`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LeadActivity` ADD CONSTRAINT `LeadActivity_leadId_fkey` FOREIGN KEY (`leadId`) REFERENCES `Lead`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Appointment` ADD CONSTRAINT `Appointment_orgId_fkey` FOREIGN KEY (`orgId`) REFERENCES `Organization`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Appointment` ADD CONSTRAINT `Appointment_contactId_fkey` FOREIGN KEY (`contactId`) REFERENCES `Contact`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Appointment` ADD CONSTRAINT `Appointment_leadId_fkey` FOREIGN KEY (`leadId`) REFERENCES `Lead`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `MissedCallFollowUp` ADD CONSTRAINT `MissedCallFollowUp_orgId_fkey` FOREIGN KEY (`orgId`) REFERENCES `Organization`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `MissedCallFollowUp` ADD CONSTRAINT `MissedCallFollowUp_callId_fkey` FOREIGN KEY (`callId`) REFERENCES `Call`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `MissedCallFollowUp` ADD CONSTRAINT `MissedCallFollowUp_contactId_fkey` FOREIGN KEY (`contactId`) REFERENCES `Contact`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;
