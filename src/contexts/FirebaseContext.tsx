import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import {
  onAuthStateChanged,
  signInWithPopup,
  signOut,
  type User,
} from 'firebase/auth';
import { doc, getDoc, serverTimestamp, setDoc, updateDoc } from 'firebase/firestore';
import { auth, db, googleProvider, testFirestoreConnection } from '../firebase.ts';
import { handleFirestoreError, OperationType } from '../firestoreErrors.ts';

interface FirebaseContextValue {
  user: User | null;
  authReady: boolean;
  authError: string | null;
  firestoreStatus: 'checking' | 'connected' | 'offline' | 'error';
  firestoreError: string | null;
  signInWithGoogle: () => Promise<void>;
  logOut: () => Promise<void>;
  refreshConnection: () => Promise<void>;
}

const FirebaseContext = createContext<FirebaseContextValue | null>(null);

export const FirebaseProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [user, setUser] = useState<User | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [firestoreStatus, setFirestoreStatus] = useState<'checking' | 'connected' | 'offline' | 'error'>('checking');
  const [firestoreError, setFirestoreError] = useState<string | null>(null);

  const refreshConnection = useCallback(async () => {
    setFirestoreStatus('checking');
    const res = await testFirestoreConnection();
    if (res.ok) {
      setFirestoreStatus('connected');
      setFirestoreError(null);
    } else if (res.offline) {
      setFirestoreStatus('offline');
      setFirestoreError(res.error);
    } else {
      setFirestoreStatus('error');
      setFirestoreError(res.error);
    }
  }, []);

  useEffect(() => {
    void refreshConnection();
    const unsub = onAuthStateChanged(
      auth,
      async (currentUser) => {
        setUser(currentUser);
        setAuthReady(true);
        if (currentUser && currentUser.emailVerified) {
          void refreshConnection();
          const path = `users/${currentUser.uid}`;
          try {
            const ref = doc(db, 'users', currentUser.uid);
            const existing = await getDoc(ref);
            const email = (currentUser.email || 'operator@exness.local').slice(0, 200);
            const displayName = (currentUser.displayName || email.split('@')[0] || 'Operator').slice(0, 120);
            const photoURL = currentUser.photoURL ? currentUser.photoURL.slice(0, 500) : undefined;

            if (!existing.exists()) {
              await setDoc(ref, {
                uid: currentUser.uid,
                email,
                displayName,
                ...(photoURL ? { photoURL } : {}),
                role: 'operator',
                exnessAccountId: '11001308369',
                createdAt: serverTimestamp(),
                updatedAt: serverTimestamp(),
              });
            } else {
              await updateDoc(ref, {
                email,
                displayName,
                ...(photoURL ? { photoURL } : {}),
                updatedAt: serverTimestamp(),
              });
            }
          } catch (err) {
            const info = handleFirestoreError(err, OperationType.WRITE, path);
            setFirestoreError(info.error);
          }
        }
      },
      (err) => {
        setAuthError(err.message);
        setAuthReady(true);
      }
    );
    return () => unsub();
  }, [refreshConnection]);

  const signInWithGoogle = useCallback(async () => {
    setAuthError(null);
    try {
      await signInWithPopup(auth, googleProvider);
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const logOut = useCallback(async () => {
    setAuthError(null);
    await signOut(auth);
  }, []);

  return (
    <FirebaseContext.Provider
      value={{
        user,
        authReady,
        authError,
        firestoreStatus,
        firestoreError,
        signInWithGoogle,
        logOut,
        refreshConnection,
      }}
    >
      {children}
    </FirebaseContext.Provider>
  );
};

export function useFirebase(): FirebaseContextValue {
  const ctx = useContext(FirebaseContext);
  if (!ctx) throw new Error('useFirebase must be used inside FirebaseProvider');
  return ctx;
}
