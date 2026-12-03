-- The team_network view was replaced by the stored network_people table
-- (20261204000001). Nothing reads the view anymore. Idempotent.
drop view if exists public.team_network;
