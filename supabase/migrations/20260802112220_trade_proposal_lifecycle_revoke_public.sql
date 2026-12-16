-- Applied to production on 2026-08-02 but never committed; recovered verbatim from
-- supabase_migrations.schema_migrations on 2026-12-16 so the local history matches.

revoke execute on function public.get_trade_proposals()                 from public;
revoke execute on function public.respond_to_trade_proposal(uuid, text) from public;
revoke execute on function public.complete_trade_proposal(uuid)         from public;
revoke execute on function public.mark_trade_settled(uuid)              from public;

grant execute on function public.get_trade_proposals()                 to authenticated;
grant execute on function public.respond_to_trade_proposal(uuid, text) to authenticated;
grant execute on function public.complete_trade_proposal(uuid)         to authenticated;
grant execute on function public.mark_trade_settled(uuid)              to authenticated;

notify pgrst, 'reload schema';
