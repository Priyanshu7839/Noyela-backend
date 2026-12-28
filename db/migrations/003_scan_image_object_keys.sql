ALTER TABLE scan_images ADD COLUMN IF NOT EXISTS object_key TEXT;
ALTER TABLE scan_images ALTER COLUMN image_data DROP NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS scan_images_object_key_idx
  ON scan_images (object_key)
  WHERE object_key IS NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'scan_images_data_or_object_key_check'
      AND conrelid = 'scan_images'::regclass
  ) THEN
    ALTER TABLE scan_images
      ADD CONSTRAINT scan_images_data_or_object_key_check
      CHECK (image_data IS NOT NULL OR object_key IS NOT NULL);
  END IF;
END $$;
