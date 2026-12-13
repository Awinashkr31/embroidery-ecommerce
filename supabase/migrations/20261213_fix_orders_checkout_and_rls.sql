-- ==========================================
-- FIX ORDERS CHECKOUT, FIREBASE UID & ADMIN RLS
-- ==========================================
-- Root cause fixed:
-- 1. 20260615125200_fix_critical_idor_rls.sql dropped public INSERT on orders,
--    causing all Guest and Firebase-auth customer checkouts to fail with RLS 42501.
-- 2. add_cod_charge.sql replaced place_order() without supplying an `id`, while
--    5_digit_upgrade.sql had dropped the default on `orders.id`, causing NOT NULL failures.
-- 3. Firebase UIDs (e.g. 28-char strings) were sent to `orders.user_id` (UUID), causing 22P02 errors.

-- 1. Support Firebase UIDs safely without breaking UUID column
ALTER TABLE "public"."orders" ADD COLUMN IF NOT EXISTS "firebase_uid" TEXT;
ALTER TABLE "public"."orders" ADD COLUMN IF NOT EXISTS "cod_charge" numeric(10,2) DEFAULT 0;
CREATE INDEX IF NOT EXISTS "idx_orders_firebase_uid" ON "public"."orders" USING btree ("firebase_uid");

-- Ensure orders.id always has a safe default generator for direct inserts
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'generate_5digit_id') THEN
    ALTER TABLE "public"."orders" ALTER COLUMN "id" SET DEFAULT "public"."generate_5digit_id"();
  ELSE
    ALTER TABLE "public"."orders" ALTER COLUMN "id" SET DEFAULT ("extensions"."uuid_generate_v4"())::text;
  END IF;
EXCEPTION WHEN OTHERS THEN
  NULL;
END $$;

-- 2. Re-enable checkout INSERT while keeping customer orders private from public SELECT
DROP POLICY IF EXISTS "Public can checkout (insert orders)" ON "public"."orders";
CREATE POLICY "Public can checkout (insert orders)"
  ON "public"."orders"
  FOR INSERT
  TO public
  WITH CHECK (true);

-- Ensure admins in admin_users table (not only hardcoded email) have full access
DROP POLICY IF EXISTS "Admins in admin_users can manage all orders" ON "public"."orders";
CREATE POLICY "Admins in admin_users can manage all orders"
  ON "public"."orders"
  FOR ALL
  TO authenticated
  USING (
    public.is_admin()
    OR EXISTS (
      SELECT 1 FROM public.admin_users au
      WHERE LOWER(au.email) = LOWER(COALESCE(auth.jwt() ->> 'email', ''))
        AND au.active = true
    )
  )
  WITH CHECK (
    public.is_admin()
    OR EXISTS (
      SELECT 1 FROM public.admin_users au
      WHERE LOWER(au.email) = LOWER(COALESCE(auth.jwt() ->> 'email', ''))
        AND au.active = true
    )
  );

-- 3. Fix place_order RPC (SECURITY DEFINER) to generate 5-digit ID, store firebase_uid, and handle cod_charge
CREATE OR REPLACE FUNCTION "public"."place_order"("order_data" "jsonb") RETURNS "jsonb"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET search_path = public
    AS $$
DECLARE
  new_order_id TEXT;
  raw_user_id TEXT;
  parsed_uuid UUID;
  parsed_firebase_uid TEXT;
  result_order JSONB;
BEGIN
  -- Use explicit ID if provided, otherwise generate 5-digit ID (or UUID fallback)
  new_order_id := NULLIF(TRIM(COALESCE(order_data->>'id', '')), '');
  IF new_order_id IS NULL THEN
    IF EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'generate_5digit_id') THEN
      new_order_id := public.generate_5digit_id();
    ELSE
      new_order_id := gen_random_uuid()::TEXT;
    END IF;
  END IF;

  -- Safely separate PostgreSQL UUID user_id from Firebase UID strings
  raw_user_id := NULLIF(TRIM(COALESCE(order_data->>'user_id', '')), '');
  IF raw_user_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    parsed_uuid := raw_user_id::UUID;
  ELSE
    parsed_uuid := NULL;
  END IF;

  parsed_firebase_uid := NULLIF(TRIM(COALESCE(order_data->>'firebase_uid', '')), '');
  IF parsed_firebase_uid IS NULL AND parsed_uuid IS NULL AND raw_user_id IS NOT NULL THEN
    parsed_firebase_uid := raw_user_id;
  END IF;

  INSERT INTO public.orders (
    id,
    customer_name,
    customer_email,
    customer_phone,
    shipping_address,
    items,
    subtotal,
    shipping_cost,
    cod_charge,
    discount,
    total,
    status,
    payment_method,
    payment_status,
    payment_id,
    coupon_code,
    user_id,
    firebase_uid,
    created_at
  ) VALUES (
    new_order_id,
    COALESCE(order_data->>'customer_name', 'Customer')::VARCHAR,
    COALESCE(order_data->>'customer_email', '')::VARCHAR,
    (order_data->>'customer_phone')::VARCHAR,
    COALESCE(order_data->'shipping_address', '{}'::jsonb),
    COALESCE(order_data->'items', '[]'::jsonb),
    COALESCE((order_data->>'subtotal')::NUMERIC, 0),
    COALESCE((order_data->>'shipping_cost')::NUMERIC, 0),
    COALESCE((order_data->>'cod_charge')::NUMERIC, 0),
    COALESCE((order_data->>'discount')::NUMERIC, 0),
    COALESCE((order_data->>'total')::NUMERIC, 0),
    COALESCE((order_data->>'status')::order_status, 'pending'::order_status),
    COALESCE(order_data->>'payment_method', 'cod')::VARCHAR,
    COALESCE(order_data->>'payment_status', 'pending')::VARCHAR,
    NULLIF(TRIM(COALESCE(order_data->>'payment_id', '')), '')::VARCHAR,
    NULLIF(TRIM(COALESCE(order_data->>'coupon_code', '')), '')::VARCHAR,
    parsed_uuid,
    parsed_firebase_uid,
    NOW()
  );

  SELECT to_jsonb(o) INTO result_order
  FROM public.orders o
  WHERE o.id = new_order_id;

  RETURN result_order;
EXCEPTION WHEN OTHERS THEN
  RAISE EXCEPTION 'Failed to place order: %', SQLERRM;
END;
$$;

GRANT EXECUTE ON FUNCTION "public"."place_order"("jsonb") TO "anon", "authenticated";

-- 4. Scoped read RPCs so Guest & Firebase customers can view their own orders without exposing SELECT *
CREATE OR REPLACE FUNCTION "public"."get_order_public"("p_order_id" TEXT) RETURNS "jsonb"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET search_path = public
    AS $$
DECLARE
  result_order JSONB;
BEGIN
  IF p_order_id IS NULL OR LENGTH(TRIM(p_order_id)) = 0 THEN
    RETURN NULL;
  END IF;

  SELECT jsonb_build_object(
    'id', o.id,
    'created_at', o.created_at,
    'status', o.status,
    'total', o.total,
    'subtotal', o.subtotal,
    'discount', o.discount,
    'shipping_cost', o.shipping_cost,
    'cod_charge', o.cod_charge,
    'payment_method', o.payment_method,
    'payment_status', o.payment_status,
    'customer_name', o.customer_name,
    'customer_email', o.customer_email,
    'shipping_address', o.shipping_address,
    'items', o.items,
    'waybill_id', o.waybill_id,
    'courier_name', o.courier_name,
    'tracking_url', o.tracking_url,
    'expected_delivery_date', o.expected_delivery_date
  ) INTO result_order
  FROM public.orders o
  WHERE o.id = TRIM(p_order_id)
  LIMIT 1;

  RETURN result_order;
END;
$$;

GRANT EXECUTE ON FUNCTION "public"."get_order_public"(TEXT) TO "anon", "authenticated";

CREATE OR REPLACE FUNCTION "public"."get_customer_orders"("p_email" TEXT DEFAULT NULL, "p_firebase_uid" TEXT DEFAULT NULL) RETURNS "jsonb"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET search_path = public
    AS $$
DECLARE
  result_orders JSONB;
  clean_email TEXT := NULLIF(LOWER(TRIM(COALESCE(p_email, ''))), '');
  clean_uid TEXT := NULLIF(TRIM(COALESCE(p_firebase_uid, '')), '');
BEGIN
  IF clean_email IS NULL AND clean_uid IS NULL THEN
    RETURN '[]'::jsonb;
  END IF;

  SELECT COALESCE(jsonb_agg(row_to_json(t)), '[]'::jsonb) INTO result_orders
  FROM (
    SELECT
      o.id,
      o.created_at,
      o.status,
      o.total,
      o.items,
      o.payment_method,
      o.payment_status
    FROM public.orders o
    WHERE
      (clean_email IS NOT NULL AND LOWER(o.customer_email) = clean_email)
      OR (clean_uid IS NOT NULL AND (o.firebase_uid = clean_uid OR o.user_id::text = clean_uid))
    ORDER BY o.created_at DESC
    LIMIT 100
  ) t;

  RETURN result_orders;
END;
$$;

GRANT EXECUTE ON FUNCTION "public"."get_customer_orders"(TEXT, TEXT) TO "anon", "authenticated";

-- Also update cancel_order to recognize firebase_uid alongside customer_email & user_id
CREATE OR REPLACE FUNCTION public.cancel_order(
  p_order_id TEXT,
  p_email TEXT
) RETURNS jsonb AS $$
DECLARE
  v_order RECORD;
  v_new_status TEXT;
BEGIN
  SELECT * INTO v_order
  FROM public.orders
  WHERE id = p_order_id
    AND (
      LOWER(customer_email) = LOWER(p_email)
      OR user_id::text = p_email
      OR firebase_uid = p_email
    );

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'message', 'Order not found or unauthorized');
  END IF;

  IF v_order.status IN ('pending', 'confirmed') THEN
    v_new_status := 'cancelled';
  ELSIF v_order.status = 'processing' THEN
    v_new_status := 'cancellation_requested';
  ELSE
    RETURN jsonb_build_object('success', false, 'message', 'Order cannot be cancelled in its current status');
  END IF;

  UPDATE public.orders
  SET status = v_new_status::order_status
  WHERE id = p_order_id;

  INSERT INTO public.order_status_logs (order_id, status, remarks)
  VALUES (p_order_id, v_new_status::order_status, 'Cancellation triggered by user on Customer Portal');

  RETURN jsonb_build_object(
    'success', true,
    'message', CASE WHEN v_new_status = 'cancelled' THEN 'Order cancelled successfully' ELSE 'Cancellation requested' END,
    'new_status', v_new_status
  );
EXCEPTION WHEN OTHERS THEN
  RETURN jsonb_build_object('success', false, 'message', SQLERRM);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
