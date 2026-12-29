-- Follow-up to demo-quota-migration.sql (already deployed on production).
-- Lifetime visitor allowance, daily/minute network limits unchanged.
-- Preserve prior usage; no changes to tenants, payments or credentials.
BEGIN;
-- Freeze old admission function during backfill/function replacement.
-- Existing requests finish; conflicting inserts wait until commit.
LOCK TABLE public.stayai_demo_quota_buckets IN SHARE ROW EXCLUSIVE MODE;
CREATE TABLE IF NOT EXISTS public.stayai_demo_visitor_lifetime (
  visitor_key text PRIMARY KEY CHECK (visitor_key ~ '^[0-9a-f]{64}$'),
  chat_used integer NOT NULL DEFAULT 0 CHECK (chat_used BETWEEN 0 AND 5),
  voice_used integer NOT NULL DEFAULT 0 CHECK (voice_used BETWEEN 0 AND 3)
);
ALTER TABLE public.stayai_demo_visitor_lifetime ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.stayai_demo_visitor_lifetime FROM PUBLIC, anon, authenticated, service_role;
-- Import all retained daily visitor buckets. Caps prevent a historic allowance
-- being reset. This is idempotent on reruns, never reducing existing usage.
INSERT INTO public.stayai_demo_visitor_lifetime AS v(visitor_key,chat_used,voice_used)
SELECT bucket_key, LEAST(5,COALESCE(SUM(used) FILTER(WHERE bucket_type='visitor_day'),0))::integer,
       LEAST(3,COALESCE(SUM(used) FILTER(WHERE bucket_type='voice_day'),0))::integer
FROM public.stayai_demo_quota_buckets WHERE bucket_type IN ('visitor_day','voice_day')
GROUP BY bucket_key
ON CONFLICT(visitor_key) DO UPDATE SET chat_used=GREATEST(v.chat_used,EXCLUDED.chat_used),
 voice_used=GREATEST(v.voice_used,EXCLUDED.voice_used);
CREATE OR REPLACE FUNCTION public.stayai_consume_demo_quota(p_visitor_key text,p_network_key text,p_kind text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_now timestamptz := clock_timestamp();
  v_day timestamptz := date_trunc('day',v_now,'UTC');
  v_min timestamptz := date_trunc('minute',v_now);
  v_visitor integer;
  v_voice integer;
  v_net_day integer;
  v_net_min integer;
  v_retry integer;
  v_reason text;
BEGIN
  IF p_kind IS NULL OR p_kind NOT IN ('text','voice') OR p_visitor_key IS NULL OR p_network_key IS NULL
     OR p_visitor_key !~ '^[0-9a-f]{64}$' OR p_network_key !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'Invalid demo quota request';
  END IF;
  -- Fixed lock order, including across concurrent processes and devices.
  PERFORM pg_advisory_xact_lock(hashtextextended('stayai-demo-network:'||p_network_key,0));
  PERFORM pg_advisory_xact_lock(hashtextextended('stayai-demo-visitor:'||p_visitor_key,0));
  SELECT COALESCE(MAX(chat_used),0),COALESCE(MAX(voice_used),0) INTO v_visitor,v_voice
    FROM public.stayai_demo_visitor_lifetime WHERE visitor_key=p_visitor_key;
  SELECT COALESCE(MAX(used),0) INTO v_net_day FROM public.stayai_demo_quota_buckets
    WHERE bucket_type='network_day' AND bucket_key=p_network_key AND window_start=v_day;
  SELECT COALESCE(MAX(used),0) INTO v_net_min FROM public.stayai_demo_quota_buckets
    WHERE bucket_type='network_minute' AND bucket_key=p_network_key AND window_start=v_min;
  v_retry := GREATEST(1,CEIL(EXTRACT(EPOCH FROM (v_day+interval '1 day'-v_now)))::integer);
  IF v_visitor >= 5 THEN v_reason := 'visitor_lifetime'; v_retry := NULL;
  ELSIF p_kind='voice' AND v_voice >= 3 THEN v_reason := 'voice_lifetime'; v_retry := NULL;
  ELSIF v_net_day >= 60 THEN v_reason := 'network_day';
  ELSIF v_net_min >= 6 THEN
    v_reason := 'network_minute';
    v_retry := GREATEST(1,CEIL(EXTRACT(EPOCH FROM (v_min+interval '1 minute'-v_now)))::integer);
  END IF;
  IF v_reason IS NOT NULL THEN
    RETURN jsonb_build_object('allowed',false,'remaining',GREATEST(0,5-v_visitor),'voice_remaining',GREATEST(0,3-v_voice),'reason',v_reason,'retry_after',v_retry);
  END IF;
  INSERT INTO public.stayai_demo_quota_buckets AS b(bucket_type,bucket_key,window_start,used) VALUES
    ('network_day',p_network_key,v_day,1),('network_minute',p_network_key,v_min,1)
    ON CONFLICT(bucket_type,bucket_key,window_start) DO UPDATE SET used=b.used+1;
  IF p_kind='voice' THEN
    INSERT INTO public.stayai_demo_visitor_lifetime AS v(visitor_key,voice_used)
      VALUES(p_visitor_key,1) ON CONFLICT(visitor_key) DO UPDATE SET voice_used=v.voice_used+1;
    v_voice := v_voice + 1;
  ELSE
    INSERT INTO public.stayai_demo_visitor_lifetime AS v(visitor_key,chat_used)
      VALUES(p_visitor_key,1) ON CONFLICT(visitor_key) DO UPDATE SET chat_used=v.chat_used+1;
    v_visitor := v_visitor + 1;
  END IF;
  -- Bounded cleanup of old network buckets only. Lifetime counters are
  -- deliberately not expired. Keep old daily buckets for rollback/audit.
  IF random()<0.02 AND pg_try_advisory_xact_lock(734821300) THEN
    DELETE FROM public.stayai_demo_quota_buckets WHERE ctid IN
      (SELECT ctid FROM public.stayai_demo_quota_buckets WHERE bucket_type IN ('network_day','network_minute') AND window_start<v_day-interval '2 days' LIMIT 500);
  END IF;
  RETURN jsonb_build_object('allowed',true,'remaining',5-v_visitor,'voice_remaining',3-v_voice);
END $$;
REVOKE ALL ON FUNCTION public.stayai_consume_demo_quota(text,text,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.stayai_consume_demo_quota(text,text,text) TO service_role;
COMMIT;
