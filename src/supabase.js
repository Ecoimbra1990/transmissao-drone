import { createClient } from '@supabase/supabase-js';

export const supabaseUrl = import.meta.env.VITE_SUPABASE_URL?.trim();
export const supabasePublishableKey = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY?.trim();
export const mediaGatewayUrl = import.meta.env.VITE_MEDIA_GATEWAY_URL?.trim().replace(/\/+$/, '') || '';
export const localPanel = import.meta.env.VITE_LOCAL_PANEL === 'true'
  || ['localhost', '127.0.0.1', '::1'].includes(window.location.hostname);
export const supabaseEnabled = Boolean(supabaseUrl && supabasePublishableKey && !localPanel);
export const whatsappPhone = import.meta.env.VITE_WHATSAPP_PHONE?.replace(/\D/g, '') || '';

export const supabase = supabaseEnabled
  ? createClient(supabaseUrl, supabasePublishableKey, {
    auth: {
      autoRefreshToken: true,
      detectSessionInUrl: true,
      persistSession: true,
    },
  })
  : null;
