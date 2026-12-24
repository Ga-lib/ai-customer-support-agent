import { initializeApp, type FirebaseApp } from "firebase/app";
import {
  getAuth,
  GoogleAuthProvider,
  signInWithPopup,
  signOut as firebaseSignOut,
  type Auth,
  type User,
} from "firebase/auth";
import { getFirestore, type Firestore } from "firebase/firestore";
import rawConfig from "../firebase-applet-config.json";

interface FirebaseAppletConfig {
  apiKey: string;
  authDomain: string;
  projectId: string;
  storageBucket: string;
  messagingSenderId: string;
  appId: string;
  firestoreDatabaseId?: string;
}

const config = rawConfig as FirebaseAppletConfig;

let app: FirebaseApp | null = null;
let auth: Auth | null = null;
let db: Firestore | null = null;

if (config?.apiKey && config?.projectId) {
  app = initializeApp(config);
  auth = getAuth(app);
  db = getFirestore(app, config.firestoreDatabaseId || "(default)");
}

export { auth, db };

export function normalizeLocalhost(): boolean {
  const url = new URL(window.location.href);
  if (url.hostname === "127.0.0.1") {
    url.hostname = "localhost";
    window.location.replace(url.toString());
    return true;
  }
  return false;
}

export async function signInWithGoogle(): Promise<{
  user: User | null;
  needsStandaloneTab: boolean;
  error?: string;
}> {
  if (!auth) {
    return { user: null, needsStandaloneTab: false, error: "Sign-in is not configured in this environment." };
  }
  if (normalizeLocalhost()) {
    return { user: null, needsStandaloneTab: false };
  }
  try {
    const provider = new GoogleAuthProvider();
    const cred = await signInWithPopup(auth, provider);
    return { user: cred.user, needsStandaloneTab: false };
  } catch (err: unknown) {
    const code = (err as { code?: string })?.code || "";
    const embedded = window.self !== window.top;
    if (
      embedded ||
      code === "auth/popup-blocked" ||
      code === "auth/popup-closed-by-user" ||
      code === "auth/cancelled-popup-request" ||
      code === "auth/unauthorized-domain"
    ) {
      return {
        user: null,
        needsStandaloneTab: true,
        error: "Popup sign-in was blocked in this view. Open the app in a browser tab to sign in.",
      };
    }
    return {
      user: null,
      needsStandaloneTab: false,
      error: err instanceof Error ? err.message : "Could not complete Google sign-in.",
    };
  }
}

export async function signOutUser(): Promise<void> {
  if (auth) await firebaseSignOut(auth);
}

export function getStandaloneUrl(): string {
  const url = new URL(window.location.href);
  if (url.hostname === "127.0.0.1") url.hostname = "localhost";
  return url.toString();
}
