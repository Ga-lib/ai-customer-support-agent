import { initializeApp, type FirebaseApp } from "firebase/app";
import {
  getAuth,
  GoogleAuthProvider,
  signInWithPopup,
  signOut as firebaseSignOut,
  type Auth,
  type User,
} from "firebase/auth";
import rawConfig from "../firebase-applet-config.json";

interface FirebaseAppletConfig {
  apiKey: string;
  authDomain: string;
  projectId: string;
  storageBucket: string;
  messagingSenderId: string;
  appId: string;
}

const config = rawConfig as FirebaseAppletConfig;

let app: FirebaseApp | null = null;
let auth: Auth | null = null;

if (config?.apiKey && config?.projectId) {
  app = initializeApp(config);
  auth = getAuth(app);
}

export { auth };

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
    if (window.self !== window.top) {
      return {
        user: null,
        needsStandaloneTab: true,
        error: "Popup sign-in was blocked in this view. Open the app in a browser tab to sign in.",
      };
    }
    const code = (err as { code?: string })?.code || "";
    // Closing the window is a choice, not a problem to report.
    if (code === "auth/popup-closed-by-user" || code === "auth/cancelled-popup-request") {
      return { user: null, needsStandaloneTab: false };
    }
    const known: Record<string, string> = {
      "auth/popup-blocked": "Your browser blocked the sign-in window. Allow pop-ups for this site and try again.",
      "auth/unauthorized-domain": "Google sign-in is not enabled for this web address.",
      "auth/network-request-failed": "Could not reach Google. Check your connection and try again.",
    };
    return {
      user: null,
      needsStandaloneTab: false,
      error: known[code] || "Could not complete Google sign-in. Please try again.",
    };
  }
}

/** The signed-in account's token. Waits for a saved session to load, so nobody is a visitor by mistake. */
export async function getSignInToken(forceRefresh = false): Promise<string | undefined> {
  if (!auth) return undefined;
  await auth.authStateReady();
  return auth.currentUser?.getIdToken(forceRefresh);
}

export async function signOutUser(): Promise<void> {
  if (auth) await firebaseSignOut(auth);
}

export function getStandaloneUrl(): string {
  const url = new URL(window.location.href);
  if (url.hostname === "127.0.0.1") url.hostname = "localhost";
  return url.toString();
}
