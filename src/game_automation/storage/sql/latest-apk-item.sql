SELECT data
FROM events
WHERE run_id = :run_id
  AND kind IN (SELECT value FROM json_each(:kinds))
  AND json_extract(data, '$.payload.index') = :apk_index
ORDER BY seq DESC
LIMIT 1;
