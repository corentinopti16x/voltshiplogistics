-- SKU automatique sur les nouveaux produits Shopify (décision de Corentin, 30/11/2026).
-- ECCANG ignore sans rien dire une ligne de commande sans SKU : la commande part incomplète
-- (packs Belorna, premières commandes Kouty). Avec un SKU qu'il ne connaît pas, il la bloque.
-- Le cron product-reconcile écrit donc un SKU sur chaque variante active sans SKU, uniquement
-- dans le champ SKU, et seulement pour les clients où cette colonne est à true.
alter table public.clients
  add column if not exists shopify_sku_autowrite boolean not null default true;

comment on column public.clients.shopify_sku_autowrite is
  'true = l''app écrit un SKU sur les variantes Shopify qui n''en ont pas (champ SKU uniquement).';

-- Melvyn : jamais d'écriture sur ses boutiques sans son accord.
update public.clients set shopify_sku_autowrite = false where upper(name) = 'MELVYN';
