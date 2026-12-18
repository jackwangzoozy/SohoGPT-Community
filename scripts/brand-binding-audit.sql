-- PostgreSQL 16. Run in a read-only transaction.
WITH tasks AS (
  SELECT id, user_id, company_id, smtp_id, smtp_ids IS JSON ARRAY AS pool_valid,
         CASE WHEN smtp_ids IS JSON ARRAY THEN smtp_ids::json ELSE '[]'::json END AS pool
  FROM campaigns
), refs AS (
  SELECT t.id, t.user_id, ref.value #>> '{}' AS mailbox_id,
         json_typeof(ref.value) <> 'string' OR ref.value #>> '{}' = '' AS invalid
  FROM tasks t CROSS JOIN LATERAL json_array_elements(t.pool) ref(value)
  UNION
  SELECT id, user_id, smtp_id, false FROM tasks WHERE smtp_id <> ''
), pools AS (
  SELECT r.id, r.user_id, r.mailbox_id,
         r.invalid OR b.id IS NULL OR NOT (b.company_ids IS JSON ARRAY) AS invalid,
         CASE WHEN b.company_ids IS JSON ARRAY THEN b.company_ids::json ELSE '[]'::json END AS brands
  FROM refs r LEFT JOIN smtp_accounts b ON b.user_id = r.user_id AND b.id = r.mailbox_id
), boxes AS (
  SELECT p.id, p.mailbox_id, p.invalid, json_array_length(p.brands) AS raw_count,
         ARRAY(SELECT v.value #>> '{}' FROM json_array_elements(p.brands) v(value)
               WHERE json_typeof(v.value) = 'string') AS ids,
         ARRAY(SELECT co.id FROM companies co WHERE co.user_id = p.user_id AND EXISTS (
                 SELECT FROM json_array_elements_text(p.brands) v(value) WHERE v.value = co.id
               )) AS live_ids,
         EXISTS (SELECT FROM json_array_elements(p.brands) v(value)
                 WHERE json_typeof(v.value) <> 'string' OR NOT EXISTS (
                   SELECT FROM companies co WHERE co.user_id = p.user_id AND co.id = v.value #>> '{}'
                 )) AS broken_brand
  FROM pools p
), checked AS (
  SELECT t.id, t.user_id, t.company_id, c.name,
         COALESCE((SELECT json_agg(b.ids ORDER BY b.mailbox_id) FROM boxes b WHERE b.id = t.id), '[]'::json) AS mailbox_brand_ids,
         EXISTS (SELECT FROM boxes b WHERE b.id = t.id AND NOT b.invalid AND b.raw_count = 0) AS empty_box,
         NOT t.pool_valid OR (t.smtp_id <> '' AND json_array_length(t.pool) > 0
           AND NOT EXISTS (SELECT FROM json_array_elements_text(t.pool) v(value) WHERE v.value = t.smtp_id))
           OR EXISTS (SELECT FROM boxes b WHERE b.id = t.id AND (b.invalid OR b.broken_brand)) AS broken_pool,
         EXISTS (SELECT FROM boxes b WHERE b.id = t.id AND cardinality(b.live_ids) > 0) AS restricted,
         ARRAY(SELECT co.id FROM companies co WHERE co.user_id = t.user_id AND NOT EXISTS (
                 SELECT FROM boxes b WHERE b.id = t.id AND cardinality(b.live_ids) > 0 AND NOT co.id = ANY(b.live_ids)
               )) AS compatible
  FROM tasks t LEFT JOIN companies c ON c.user_id = t.user_id AND c.id = t.company_id
)
SELECT id AS task_id, user_id AS tenant_id, company_id AS brand_id, name AS brand_name, mailbox_brand_ids,
       company_id = '' OR empty_box AS is_empty,
       (company_id <> '' AND name IS NULL) OR broken_pool AS is_dangling,
       (restricted AND cardinality(compatible) = 0)
         OR (company_id = '' AND cardinality(compatible) > 1)
         OR (name IS NOT NULL AND NOT company_id = ANY(compatible)) AS multi_brand_conflict
FROM checked ORDER BY user_id, id;
