-- Remember the status a decision/task had before archiving, so restore returns it
-- to that status instead of a hardcoded 'open'.
ALTER TABLE "decisions" ADD COLUMN "archived_from_status" TEXT;
ALTER TABLE "tasks" ADD COLUMN "archived_from_status" TEXT;
