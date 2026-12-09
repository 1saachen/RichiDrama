-- Empty credentials and no model bindings until an administrator configures this connection.
INSERT INTO ai_provider_connections (name, provider, base_url, api_key, is_active, created_at, updated_at)
SELECT '千问 HappyWan', 'qianwenai-happywan', 'https://maas.qianwenaiapi.com', '', 1,
       strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE NOT EXISTS (SELECT 1 FROM ai_provider_connections WHERE provider = 'qianwenai-happywan' AND owner_tenant_id IS NULL);
