/**
 * firebase/config.js
 * Firebase client-side initialization for Next.js frontend
 */

import { initializeApp, getApps } from 'firebase/app';
import {
  getAuth,
  signInWithEmailAndPassword,
  signOut,
  onAuthStateChanged,
  setPersistence,
  browserLocalPersistence,
} from 'firebase/auth';
import { getFirestore, doc, getDoc } from 'firebase/firestore';

// ─── Firebase Config ──────────────────────────────────────────────────────────
// Store these in .env.local (Next.js) — NEVER hardcode in source
const firebaseConfig = {
  apiKey:            process.env.NEXT_PUBLIC_FIREBASE_API_KEY,
  authDomain:        process.env.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN,
  projectId:         process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID,
  storageBucket:     process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET,
  messagingSenderId: process.env.NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID,
  appId:             process.env.NEXT_PUBLIC_FIREBASE_APP_ID,
};

// ─── Singleton Init ───────────────────────────────────────────────────────────
const app  = getApps().length === 0 ? initializeApp(firebaseConfig) : getApps()[0];
const auth = getAuth(app);
const db   = getFirestore(app);

// Persist auth session in localStorage
setPersistence(auth, browserLocalPersistence);

// ─── Auth Helpers ─────────────────────────────────────────────────────────────

/**
 * Login with email and password.
 * Returns { user, role, idToken } on success.
 * Throws on failure (wrong password, user not found, etc.)
 */
export async function loginWithEmail(email, password) {
  const credential = await signInWithEmailAndPassword(auth, email, password);
  const { user } = credential;

  // Get ID token with custom claims (role is set as custom claim by backend)
  const idTokenResult = await user.getIdTokenResult();
  const role = idTokenResult.claims.role || 'manager'; // default to manager

  return {
    user,
    role,
    idToken: idTokenResult.token,
    uid: user.uid,
    email: user.email,
    displayName: user.displayName,
  };
}

/**
 * Get current user's role from Firebase ID token custom claims.
 * Always fetch fresh to reflect role changes.
 */
export async function getCurrentUserRole() {
  const user = auth.currentUser;
  if (!user) return null;

  // Force refresh to get latest custom claims
  const idTokenResult = await user.getIdTokenResult(true);
  return idTokenResult.claims.role || null;
}

/**
 * Get a fresh ID token for API calls.
 * Pass this as Authorization: Bearer <token> header.
 */
export async function getIdToken() {
  const user = auth.currentUser;
  if (!user) throw new Error('Not authenticated');
  return user.getIdToken();
}

/**
 * Subscribe to auth state changes.
 * Callback receives { user, role } or null on logout.
 */
export function onAuthChange(callback) {
  return onAuthStateChanged(auth, async (user) => {
    if (!user) return callback(null);
    const idTokenResult = await user.getIdTokenResult();
    callback({
      user,
      role: idTokenResult.claims.role || 'manager',
      uid: user.uid,
      email: user.email,
      displayName: user.displayName,
    });
  });
}

/**
 * Sign out the current user.
 */
export async function logout() {
  await signOut(auth);
}

// ─── Firestore Helpers ────────────────────────────────────────────────────────

/**
 * Check if a user document exists in Firestore.
 * Used for user profile data beyond what Firebase Auth stores.
 */
export async function getUserProfile(uid) {
  const docRef = doc(db, 'users', uid);
  const docSnap = await getDoc(docRef);
  return docSnap.exists() ? { uid, ...docSnap.data() } : null;
}

export { auth, db, app };
