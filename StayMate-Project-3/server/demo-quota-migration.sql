-- Public marketing demo only. Apply BEFORE deploying the JS change.
-- No changes to paid tenant quotas, messages, bookings, or provider credentials.
BEGIN;
CREATE TABLE IF NOT EXISTS public.stayai_demo_quota_buckets (
  bucket_type text NOT NULL CHECK (bucket_type IN ('visitor_day','voice_day','network_day','network_minute')),
  bucket_key text NOT NULL,
  window_start timestamptz NOT NULL,
  used integer NOT NULL DEFAULT 0 CHECK (used >= 0),
  PRIMARY KEY (bucket_type,bucket_key,window_start)
);
ALTER TABLE public.stayai_demo_quota_buckets ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.stayai_demo_quota_buckets FROM PUBLIC, anon, authenticated, service_role;
CREATE INDEX IF NOT EXISTS stayai_demo_quota_expiry_idx ON public.stayai_demo_quota_buckets (window_start);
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
  SELECT COALESCE(MAX(used),0) INTO v_visitor FROM public.stayai_demo_quota_buckets
    WHERE bucket_type='visitor_day' AND bucket_key=p_visitor_key AND window_start=v_day;
  SELECT COALESCE(MAX(used),0) INTO v_voice FROM public.stayai_demo_quota_buckets
    WHERE bucket_type='voice_day' AND bucket_key=p_visitor_key AND window_start=v_day;
  SELECT COALESCE(MAX(used),0) INTO v_net_day FROM public.stayai_demo_quota_buckets
    WHERE bucket_type='network_day' AND bucket_key=p_network_key AND window_start=v_day;
  SELECT COALESCE(MAX(used),0) INTO v_net_min FROM public.stayai_demo_quota_buckets
    WHERE bucket_type='network_minute' AND bucket_key=p_network_key AND window_start=v_min;
  v_retry := GREATEST(1,CEIL(EXTRACT(EPOCH FROM (v_day+interval '1 day'-v_now)))::integer);
  IF v_visitor >= 5 THEN v_reason := 'visitor_day';
  ELSIF p_kind='voice' AND v_voice >= 3 THEN v_reason := 'voice_day';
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
    INSERT INTO public.stayai_demo_quota_buckets AS b(bucket_type,bucket_key,window_start,used)
      VALUES('voice_day',p_visitor_key,v_day,1)
      ON CONFLICT(bucket_type,bucket_key,window_start) DO UPDATE SET used=b.used+1;
    v_voice := v_voice + 1;
  ELSE
    INSERT INTO public.stayai_demo_quota_buckets AS b(bucket_type,bucket_key,window_start,used)
      VALUES('visitor_day',p_visitor_key,v_day,1)
      ON CONFLICT(bucket_type,bucket_key,window_start) DO UPDATE SET used=b.used+1;
    v_visitor := v_visitor + 1;
  END IF;
  -- Bounded, opportunistic cleanup of old HMAC counters. Persist only the
  -- 48-hour lookback, and never lock cleanup in the latency-critical path.
  IF random()<0.02 AND pg_try_advisory_xact_lock(734821300) THEN
    DELETE FROM public.stayai_demo_quota_buckets WHERE ctid IN
      (SELECT ctid FROM public.stayai_demo_quota_buckets WHERE window_start<v_day-interval '2 days' LIMIT 500);
  END IF;
  RETURN jsonb_build_object('allowed',true,'remaining',5-v_visitor,'voice_remaining',3-v_voice);
END $$;
REVOKE ALL ON FUNCTION public.stayai_consume_demo_quota(text,text,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.stayai_consume_demo_quota(text,text,text) TO service_role;
COMMIT;
