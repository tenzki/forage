-- Asset bytes are content-addressed files verified on read; nothing ever read
-- or wrote this table.
DROP TABLE IF EXISTS asset_cache;
