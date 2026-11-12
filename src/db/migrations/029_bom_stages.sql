-- BOM by stage: cutting (fabric BOM), stitching (material BOM) and packing (packing BOM).
-- A line may need sub-contracting: we send an input item to a job worker (e.g. grey fabric for dyeing) and get the line's item back,
-- losing some to shrinkage or wastage, so input = output ÷ (1 − loss %).
ALTER TABLE bom_line ADD COLUMN IF NOT EXISTS stage text NOT NULL DEFAULT 'STITCHING' CHECK (stage IN ('CUTTING','STITCHING','PACKING'));
UPDATE bom_line SET stage = CASE WHEN section='FABRIC' THEN 'CUTTING' WHEN section='PACKING' THEN 'PACKING' ELSE 'STITCHING' END;
ALTER TABLE bom_line ADD COLUMN IF NOT EXISTS job_work boolean NOT NULL DEFAULT false;
ALTER TABLE bom_line ADD COLUMN IF NOT EXISTS job_process text;
ALTER TABLE bom_line ADD COLUMN IF NOT EXISTS job_input_item_id uuid REFERENCES item(id);
ALTER TABLE bom_line ADD COLUMN IF NOT EXISTS job_loss_pct numeric(5,2) NOT NULL DEFAULT 0 CHECK (job_loss_pct >= 0 AND job_loss_pct < 90);
ALTER TABLE bom_line ADD COLUMN IF NOT EXISTS job_partner_id uuid REFERENCES partner(id);
ALTER TABLE bom_line ADD CONSTRAINT bom_line_job CHECK (NOT job_work OR job_input_item_id IS NOT NULL);
