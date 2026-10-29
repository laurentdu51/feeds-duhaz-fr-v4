-- Only service_role may check another email; everyone else only checks themselves.
CREATE OR REPLACE FUNCTION public.is_super_user(user_email text DEFAULT NULL::text)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path = public
AS $function$
  SELECT EXISTS (
    SELECT 1 FROM public.super_users su
    WHERE su.user_id = CASE
      WHEN auth.role() = 'service_role' AND user_email IS NOT NULL
        THEN (SELECT id FROM auth.users WHERE email = user_email)
      ELSE auth.uid()
    END
  );
$function$;

REVOKE EXECUTE ON FUNCTION public.is_super_user(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_super_user(text) TO authenticated, service_role;
