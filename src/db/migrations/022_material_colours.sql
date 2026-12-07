-- Materials with colours: a base material (parent_id NULL, e.g. "Picot elastic 8mm") can have colour variants (parent_id = the base,
-- colour_code from the Colours master, e.g. "Picot elastic 8mm, skin"). Stock is kept per colour; the base adds its colours up.
-- Stock levels on any material, base or colour: MSL (minimum stock, never go below), reorder level (buy when stock plus what is on
-- order falls to it) and reorder quantity (how much to buy then, rounded to whole packs). reorder_level already exists.
ALTER TABLE item
  ADD COLUMN colour_code text,
  ADD COLUMN min_stock   numeric(18,4) CHECK (min_stock >= 0),
  ADD COLUMN reorder_qty numeric(18,4) CHECK (reorder_qty > 0),
  ADD CONSTRAINT item_colour_needs_parent CHECK (colour_code IS NULL OR parent_id IS NOT NULL);
CREATE UNIQUE INDEX item_colour_variant ON item(parent_id, colour_code) WHERE colour_code IS NOT NULL;
