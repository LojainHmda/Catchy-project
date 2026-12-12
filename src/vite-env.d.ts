/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_FIREBASE_API_KEY?: string;
  readonly VITE_FIREBASE_AUTH_DOMAIN?: string;
  readonly VITE_FIREBASE_PROJECT_ID?: string;
  readonly VITE_FIREBASE_STORAGE_BUCKET?: string;
  readonly VITE_FIREBASE_MESSAGING_SENDER_ID?: string;
  readonly VITE_FIREBASE_APP_ID?: string;
  /** Named Firestore database (e.g. `catchy` on kartacagenai). Unset → `(default)`. */
  readonly VITE_FIRESTORE_DATABASE_ID?: string;
  readonly VITE_ADMIN_EMAIL?: string;
  readonly VITE_ADMIN_PASSWORD?: string;
  /** Extra comma-separated owner emails (always-admin); defaults always include lojain2077 + marei.eyad. */
  readonly VITE_OWNER_EMAILS?: string;
  /** Meta (Facebook/Instagram) Pixel id. Unset → no pixel. Only production builds send events. */
  readonly VITE_META_PIXEL_ID?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
