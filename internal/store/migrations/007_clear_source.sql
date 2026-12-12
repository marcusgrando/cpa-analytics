-- CPA can put a raw API key or an email address in Source. Keep the empty
-- column so earlier plugin versions can still open the database on rollback.
UPDATE requests SET source = '' WHERE source <> '';
