import { initializeApp, type FirebaseApp } from 'firebase/app';
import { getAuth, GoogleAuthProvider, type Auth } from 'firebase/auth';
import {
  doc,
  getDocFromServer,
  getFirestore,
  type Firestore,
} from 'firebase/firestore';
import firebaseConfig from '../firebase-applet-config.json';

const app: FirebaseApp = initializeApp({
  projectId: firebaseConfig.projectId,
  appId: firebaseConfig.appId,
  apiKey: firebaseConfig.apiKey,
  authDomain: firebaseConfig.authDomain,
  storageBucket: firebaseConfig.storageBucket,
  messagingSenderId: firebaseConfig.messagingSenderId,
});

export const db: Firestore = getFirestore(app, firebaseConfig.firestoreDatabaseId);
export const auth: Auth = getAuth(app);
export const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: 'select_account' });

export { firebaseConfig };

export async function testFirestoreConnection(): Promise<{
  ok: boolean;
  offline: boolean;
  error: string | null;
}> {
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
    return { ok: true, offline: false, error: null };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const offline =
      msg.includes('the client is offline') ||
      msg.includes('Failed to get document because the client is offline');
    // Note: if unauthenticated, test/connection returns permission-denied until signed in,
    // which still proves live network reachability to Firestore backend.
    const reachedServer = msg.includes('permission-denied') || msg.includes('Missing or insufficient permissions');
    if (reachedServer) {
      return { ok: true, offline: false, error: null };
    }
    return { ok: false, offline, error: msg };
  }
}
