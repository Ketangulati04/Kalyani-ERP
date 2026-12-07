-- MSL revisions: the MSL before the last change, and when it was changed.
ALTER TABLE item ADD COLUMN IF NOT EXISTS msl_prev numeric(18,4), ADD COLUMN IF NOT EXISTS msl_revised_on date;
