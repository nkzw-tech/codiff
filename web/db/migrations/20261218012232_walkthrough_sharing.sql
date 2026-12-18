-- void:allow-destructive

-- Copy both sides of the cascading foreign key before replacing the thread table.
CREATE TABLE saved_threads AS
  SELECT createdAt, filePath, id, kind, lineNumber, resolvedAt, side, sourceThreadId, startLineNumber, startSide, status, updatedAt, sectionId, walkthroughId
  FROM ShareCommentThread WHERE walkthroughId IS NOT NULL;
CREATE TABLE saved_messages AS
  SELECT * FROM ShareCommentMessage WHERE threadId IN (SELECT id FROM saved_threads);
DROP TABLE ShareCommentMessage;
DROP TABLE ShareCommentThread;

CREATE TABLE `ShareCommentThread` (
  `createdAt` integer DEFAULT (unixepoch()) NOT NULL,
  `filePath` text,
  `id` text PRIMARY KEY NOT NULL,
  `kind` text NOT NULL,
  `lineNumber` integer,
  `resolvedAt` integer,
  `side` text,
  `sourceThreadId` text,
  `startLineNumber` integer,
  `startSide` text,
  `status` text DEFAULT 'open' NOT NULL,
  `updatedAt` integer DEFAULT (unixepoch()) NOT NULL,
  `sectionId` text,
  `walkthroughId` text NOT NULL REFERENCES `Walkthrough`(`id`) ON DELETE cascade
);
CREATE INDEX `ShareCommentThread_walkthroughId_createdAt_idx`
  ON `ShareCommentThread` (`walkthroughId`, `createdAt`);
CREATE UNIQUE INDEX `ShareCommentThread_walkthroughId_sourceThreadId_key`
  ON `ShareCommentThread` (`walkthroughId`, `sourceThreadId`);

CREATE TABLE `ShareCommentMessage` (
  `authorImage` text,
  `authorName` text NOT NULL,
  `authorUserId` text REFERENCES `user`(`id`) ON DELETE set null,
  `authorUsername` text,
  `body` text NOT NULL,
  `createdAt` integer DEFAULT (unixepoch()) NOT NULL,
  `id` text PRIMARY KEY NOT NULL,
  `sourceMessageId` text,
  `threadId` text NOT NULL REFERENCES `ShareCommentThread`(`id`) ON DELETE cascade,
  `updatedAt` integer DEFAULT (unixepoch()) NOT NULL
);
CREATE INDEX `ShareCommentMessage_authorUserId_idx`
  ON `ShareCommentMessage` (`authorUserId`);
CREATE INDEX `ShareCommentMessage_threadId_createdAt_idx`
  ON `ShareCommentMessage` (`threadId`, `createdAt`);
CREATE UNIQUE INDEX `ShareCommentMessage_threadId_sourceMessageId_key`
  ON `ShareCommentMessage` (`threadId`, `sourceMessageId`);

INSERT INTO ShareCommentThread SELECT * FROM saved_threads;
INSERT INTO ShareCommentMessage SELECT * FROM saved_messages;
DROP TABLE saved_messages;
DROP TABLE saved_threads;

DELETE FROM UploadIntent WHERE shareKind != 'walkthrough';
ALTER TABLE UploadIntent DROP COLUMN shareKind;
DROP TABLE Plan;
DROP TRIGGER Walkthrough_share_quota;
ALTER TABLE ShareDailyUsage DROP COLUMN planCount;

CREATE TRIGGER `Walkthrough_share_quota`
BEFORE INSERT ON `Walkthrough`
WHEN NEW.`sharedByUserId` IS NOT NULL
BEGIN
  INSERT INTO `ShareDailyUsage` (`date`, `userId`, `walkthroughCount`)
  VALUES (date('now'), NEW.`sharedByUserId`, 1)
  ON CONFLICT (`userId`, `date`) DO UPDATE SET
    `walkthroughCount` = `walkthroughCount` + 1
  WHERE `walkthroughCount` < 50;
  SELECT RAISE(ABORT, 'share-quota-exceeded') WHERE changes() = 0;
END;
