BEGIN;
-- Nome fantasia: Radiance (não VERAZ). Só nomes visíveis; identificadores técnicos não mudam.
UPDATE clinic SET name = regexp_replace(name, '^VERAZ\s+', 'Radiance '), updated_at = now() WHERE name ~ '^VERAZ\s';
UPDATE organization SET name = regexp_replace(name, 'VERAZ', 'Radiance') WHERE name ~ 'VERAZ';
UPDATE clinic SET cancel_policy_text = replace(cancel_policy_text, 'VERAZ', 'Radiance') WHERE cancel_policy_text LIKE '%VERAZ%';
COMMIT;
