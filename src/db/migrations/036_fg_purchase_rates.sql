-- Finished goods bought from a supplier have purchase rates per article (per piece), like stitching and cutting do for job work.
ALTER TABLE rate DROP CONSTRAINT IF EXISTS rate_article_is_job;
