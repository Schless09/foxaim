-- FoxAim now asks Dover for interview access too (scorecards). Its client was registered without it,
-- so forget that one: the next "Connect Dover" registers a new client. Existing connections keep
-- their own client id and go on working.
delete from public.oauth_client_registrations where provider = 'dover';
